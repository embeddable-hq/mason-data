/**
 * WHAT A START SAYS OF ITS TABLES (src/duck/sync.ts `addedText`, `Sync.addedStatus`; the test server: every start
 * logged `added <all four tables>: they are synced at the next pass` while all four were copied and streamed from the
 * acknowledged position — read as a long re-copy that never came). One line, each table as the sync's records say it
 * is: current (polled every n s / streamed from a position), caught up by one poll first, left out of the polls, or
 * synced at the next pass WITH its reason. Offline: a real Sync over a DuckDB file whose ledger is seeded, stopped
 * before its tables are set, so the pass `setTables` kicks never runs (it would INSTALL the postgres extension over the
 * network and attach a source there is none of).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DuckStore, MASON_SCHEMA } from "../src/duck/store.ts";
import * as syncModule from "../src/duck/sync.ts";
import * as explainModule from "../src/duck/explain.ts";
import type { AddedTable, CopyState, StreamStatus, Sync as SyncClass, SyncMode, SyncReplication, TimerAt } from "../src/duck/sync.ts";
import type { Source } from "../src/cli/preflight.ts";
import { runState, type RunContext } from "../src/cli/run-server.ts";
import { EVENT_KINDS, type SyncEventInput } from "../src/duck/events.ts";
import { STATUS, streamLines, tableLines, WAIT, type RunState } from "../src/cli/commands.ts";
import * as commands from "../src/cli/commands.ts";
import { jsonText } from "../src/cli/command.ts";
import { PgCatalog } from "../src/api/postgres/catalog.ts";
import type { PgSchema } from "../src/api/postgres/schema.ts";
import { readiness, syncStateOf } from "../src/cli/readiness.ts";
import { missingRelationHint } from "../src/duck/plan.ts";

// read from the module, not imported by name: the file loads at a commit without it (scripts/fails-without.ts)
type Status = { source: string } & ({ copy: string } | { behind: string } | { refused: string } | { kept: string; off: boolean });
const { addedText } = syncModule as unknown as { addedText: (tables: readonly Status[]) => string };
const { Sync } = syncModule;
// EXPLAIN's words for how a copy is kept current (src/duck/explain.ts), read the same way
const { keptText } = explainModule as unknown as { keptText: (f: unknown, now?: number) => string };

test("tables already synced and current are said as such, in one line, never as synced at the next pass", () => {
  const line = addedText(["public.a", "public.b", "public.c", "public.d"].map((source) => ({ source, kept: "streamed from 0/16B3F28", off: false })));
  assert.equal(line, "4 tables already synced and streamed from 0/16B3F28: public.a, public.b, public.c, public.d");
});

test("each table is grouped by its state, the current first and those synced at the next pass last, each with its reason", () => {
  const line = addedText([
    { source: "public.new", copy: "never synced" },
    { source: "public.a", kept: "polled every 5s", off: false },
    { source: "public.wide", copy: "its columns changed" },
    { source: "public.caught", behind: "after its whole read" },
    { source: "public.new2", copy: "never synced" },
    { source: "public.off", kept: "sync: off (read again only by mason sync public.off)", off: true },
    { source: "public.hourly", kept: "polled every 1h", off: false },
  ]);
  assert.equal(line, "1 table already synced and polled every 5s: public.a; 1 table already synced and polled every 1h: public.hourly; " +
    "1 table already synced, sync: off (read again only by mason sync public.off): public.off; " +
    "1 table already synced, caught up by one poll first (after its whole read): public.caught; " +
    "2 tables synced at the next pass (never synced): public.new, public.new2; " +
    "1 table synced at the next pass (its columns changed): public.wide");
});

const column = (name: string, type = "bigint") => ({ name, type, notNull: true, comment: null });
const table = (name: string, rows = 10, columns = [column("id")]): AddedTable =>
  ({ source: `public.${name}`, schema: "public", table: name, key: ["id"], columns, foreignKeys: [], bytes: 0, rows });
// a source nothing listens on: never reached, the sync is stopped before anything would connect
const source = { url: "postgresql://x@127.0.0.1:1/x", remote: false, host: "127.0.0.1", port: 1, database: "x", user: "x", password: "", sslmode: "disable" } as unknown as Source;

type Started = { mode: SyncMode; replication?: SyncReplication; seed: (run: (sql: string) => Promise<unknown>) => Promise<void>; tables: AddedTable[];
  /** more of the Sync's options (a test's timings) */
  options?: Record<string, unknown> };

/** the line a Sync over `file` logs when its tables are set, after `seed` wrote its ledger */
function startLine(t: Started): Promise<string[]> {
  return withSync(t, async (_sync, logged) => logged.filter((l) => !/^the catalog could not be rebuilt|: it is stored in key order/.test(l)));
}

/** a Sync over a fresh file whose ledger `seed` wrote, stopped, its tables set: `use` reads it before the file goes
 *  (with what it logged and the events it recorded, src/duck/events.ts) */
async function withSync<T>(t: Started, use: (sync: SyncClass, logged: string[], events: SyncEventInput[]) => Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mason-duck-added-"));
  const store = await DuckStore.open(path.join(dir, "duck.db"), () => undefined, { memoryLimit: "256MB" });
  try {
    const events: SyncEventInput[] = [];
    const open = async (log: (l: string) => void, onEvent: (e: SyncEventInput) => void = () => undefined): Promise<SyncClass> => {
      const s = new Sync(store, source, "x", log, 5_000, t.mode, t.replication ?? null, { ...t.options, onEvent });
      await s.open();
      return s;
    };
    // the first open makes the ledger's tables, which the seed then fills as a run before this one left them
    await (await open(() => undefined)).stop();
    await t.seed((sql) => store.writer.run(sql));
    const logged: string[] = [];
    const sync = await open((l) => logged.push(l), (e) => { events.push(e); });
    await sync.stop();
    await sync.setTables(t.tables);
    return await use(sync, logged, events);
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** a table's ledger row as a run left it, and for a copied one its table in the synced data (a row saying copied over no
 *  table is synced again whole at the open: src/duck/sync.ts `forgetMissing`) */
const copied = (name: string, columns = [column("id")], phase = "copied", error: string | null = null): string =>
  (phase === "copied" ? `CREATE TABLE IF NOT EXISTS public."${name}" (${columns.map((c) => `"${c.name}" ${c.type}`).join(", ")}); ` : "") +
  `INSERT INTO ${MASON_SCHEMA}.copy_state VALUES ('public.${name}', '${phase}', 10, 0, 1.0, now(), ${error === null ? "NULL" : `'${error}'`}, '${JSON.stringify(columns)}')`;
const polled = (name: string): string => `INSERT INTO ${MASON_SCHEMA}.poll_state (source, snapshot, polled_at) VALUES ('public.${name}', '100:100:', now())`;
/** a table as the sources file adds it, its sync its entry's (or the file's): off, or polled every `every` */
const OFF = { mode: "off" } as const;
const every = (e: string, seconds: number) => ({ mode: "poll", every: e, seconds }) as const;

test("a start whose four tables are copied and current says so, polled every interval — no copy promised", async () => {
  const names = ["a", "b", "c", "d"];
  const lines = await startLine({
    mode: "poll", tables: names.map((n) => table(n)),
    seed: async (run) => { for (const n of names) { await run(copied(n)); await run(polled(n)); } },
  });
  assert.deepEqual(lines, ["4 tables already synced and polled every 5s: public.a, public.b, public.c, public.d"]);
});

test("a start names each table synced at the next pass with its reason, from the sync's own records", async () => {
  const lines = await startLine({
    mode: "poll",
    tables: [table("current"), table("never"), table("changed", 10, [column("id"), column("added", "text")]), table("failed"),
      table("caught"), { ...table("big", 2_000_000), sync: OFF }, table("retired"), table("outgrown")],
    seed: async (run) => {
      // a copy in the older layout carries its primary key (`findRetired`)
      await run("CREATE TABLE public.retired (id BIGINT PRIMARY KEY)");
      for (const n of ["current", "changed", "caught", "big", "retired"]) { await run(copied(n)); await run(polled(n)); }
      await run(copied("failed", [column("id")], "failed", "the source closed the connection"));
      // copied, but a numeric outgrew its DECIMAL: its watermark is gone until it is copied again, wider
      await run(copied("outgrown"));
      await run(`INSERT INTO ${MASON_SCHEMA}.catch_up VALUES ('public.caught', 'after its whole read', now())`);
    },
  });
  // its size decides nothing: a big table is polled unless its sync says off (mason add writes that for one)
  assert.deepEqual(lines, ["1 table already synced and polled every 5s: public.current; " +
    "1 table already synced, sync: off (read again only by mason sync public.big): public.big; " +
    "1 table already synced, caught up by one poll first (after its whole read): public.caught; " +
    "1 table synced at the next pass (never synced): public.never; " +
    "1 table synced at the next pass (its columns changed): public.changed; " +
    "1 table synced at the next pass (its first sync failed: the source closed the connection): public.failed; " +
    "1 table synced at the next pass (it is in an older Mason's layout, key order with an index): public.retired; " +
    "1 table synced at the next pass (a numeric value outgrew its synced DECIMAL column): public.outgrown"]);
});

test("in replication mode a current copy is streamed from the position the copy applied through; under a slot it has no record of, it is caught up first", async () => {
  const replication = { slot: "mason_x", publication: "mason_x", owned: true };
  const seed = (withSlot: boolean) => async (run: (sql: string) => Promise<unknown>): Promise<void> => {
    for (const n of ["a", "b"]) { await run(copied(n)); await run(polled(n)); }
    if (withSlot) await run(`INSERT INTO ${MASON_SCHEMA}.stream_state VALUES ('mason_x', '0/16B3F28', now())`);
  };
  const tables = [table("a"), table("b", 2_000_000)];
  assert.deepEqual(await startLine({ mode: "replication", replication, tables, seed: seed(true) }),
    ["2 tables already synced and streamed from 0/16B3F28: public.a, public.b"], "the row limit is the polls', never the stream's");
  assert.deepEqual(await startLine({ mode: "replication", replication, tables, seed: seed(false) }),
    ["2 tables already synced, caught up by one poll first (slot mason_x is new to the synced data): public.a, public.b"]);
});

// HOW A COPY IS KEPT CURRENT (src/duck/sync.ts `keptOf`): the sync's one fact, which mason status (`state`'s `kept`,
// `streamStatus`'s tables) and EXPLAIN (`keptText`) both read — a real Sync over a seeded ledger, stopped
type Kept = { by: string; state?: string; why?: string | null; position?: string; sync?: unknown; syncedAt?: string | null; nextAt?: string | null; pending?: string; copiedAt?: string | null; notRunning?: string | null };
type KeptState = { source: string; phase: string; kept?: Kept };
/** a kept without its next poll's time (when it is due: now, for a table whose interval has passed) */
const withoutNext = (k: Kept | undefined): Kept | undefined => { if (k === undefined) return k; const { nextAt: _n, ...rest } = k; return rest; };
/** kept without what its sync promises (`promisedSeconds`, `lateWhy`: tests/duck-sync-schedule.test.ts holds them) */
const bare = <K extends object | undefined>(k: K): K => { if (k === undefined) return k; const { promisedSeconds: _p, lateWhy: _w, ...rest } = k as Record<string, unknown>; return rest as K; };
const replicationX = { slot: "mason_x", publication: "mason_x", owned: true };
/** each table's state, and what mason status's stream section says of each (replication mode) */
const keptStates = (t: Started) => withSync(t, async (sync) => ({ states: sync.state() as KeptState[], stream: await sync.streamStatus() }));
const at = (states: readonly KeptState[], name: string): KeptState => states.find((s) => s.source === `public.${name}`)!;
// a project polled until 2026-10-27, its last polls still in the ledger
const lastPoll = (n: string): string => `INSERT INTO ${MASON_SCHEMA}.poll_state (source, snapshot, polled_at) VALUES ('public.${n}', '100:100:', '2026-10-27 19:58:39+00')`;
const slotAt = `INSERT INTO ${MASON_SCHEMA}.stream_state VALUES ('mason_x', '0/16B3F28', now())`;

test("a project switched to replication is said streamed by EXPLAIN and status alike, never by its last poll; the stream down is said with why", async () => {
  const tables = [table("a"), table("big", 2_000_000), table("caught")];
  const seed = (...more: string[]) => async (run: (sql: string) => Promise<unknown>): Promise<void> => {
    for (const n of ["a", "big", "caught"]) { await run(copied(n)); await run(lastPoll(n)); }
    await run(`INSERT INTO ${MASON_SCHEMA}.catch_up VALUES ('public.caught', 'after its whole read', now())`);
    for (const sql of more) await run(sql);
  };
  const { states, stream } = await keptStates({ mode: "replication", replication: replicationX, tables, seed: seed(slotAt) });
  assert.equal(states.length, 3);
  for (const st of states) {
    // mason status's stream section says the same of each table: one derivation
    const said = stream?.tables.find((t) => t.table === st.source);
    assert.deepEqual([said?.state, said?.why], [st.kept?.state, st.kept?.why], st.source);
    // its age is the copy's (the last poll's instant, as the stream has not run): never "polled"
    assert.doesNotMatch(keptText(st), /polled/);
  }
  // stopped (as this sync is, before its first pass could start the stream): the reason, never "the slot is not made"
  for (const name of ["a", "big"]) {
    assert.deepEqual(bare(at(states, name).kept), { by: "replication", slot: "mason_x", state: "streamed", why: null, position: "0/16B3F28", syncedAt: "2026-10-27T19:58:39.000Z", lastCommit: null, notRunning: "Mason is stopping" });
    // what a streamed table's sync promises, and why it would be late now: the stream not running, said by the sync
    const k = at(states, name).kept as { promisedSeconds?: number; lateWhy?: string };
    assert.deepEqual([k.promisedSeconds, k.lateWhy], [120, "the stream is not running: Mason is stopping"]);
    assert.equal(keptText(at(states, name), Date.parse("2026-10-29T19:58:39.000Z")),
      "streamed by logical replication (slot mason_x), replicated, at 0/16B3F28, last synced 2 days ago (2026-10-27 19:58:39 UTC), no change applied this run; NOT kept current now, the stream is not running: Mason is stopping");
  }
  // one owed its catch-up poll (`_mason.catch_up`): catching up, as status says it
  assert.deepEqual([at(states, "caught").kept?.state, at(states, "caught").kept?.why], ["catching-up", "caught up by one poll after its whole read"]);
  // EXPLAIN says it as mason status does: at work, never "not streamed yet" (issue 834)
  assert.match(keptText(at(states, "caught")), /^Getting the changes made since it was last synced\. You can query it meanwhile\. \(last synced \d+ days ago \(2026-10-27 19:58:39 UTC\)\)$/);

  // the replication check a pass failed (recorded on each copy's state): its words
  const failed = await keptStates({ mode: "replication", replication: replicationX, tables: [table("a")], seed: async (run) => {
    await run(copied("a", [column("id")], "copied", "replication: the publication mason_x does not exist"));
    await run(lastPoll("a"));
    await run(slotAt);
  } });
  assert.equal(at(failed.states, "a").kept?.notRunning, "the publication mason_x does not exist");
  // a slot this copy has no record of: not made yet
  const noSlot = await keptStates({ mode: "replication", replication: replicationX, tables: [table("a")], seed: async (run) => { await run(copied("a")); await run(lastPoll("a")); } });
  assert.equal(at(noSlot.states, "a").kept?.notRunning, "slot mason_x is not made yet: it starts once it is");
});

test("a polled copy says its interval and last poll, an `off` one its age and the command that syncs it; one the passes skip is NOT kept current, and why", async () => {
  const { states } = await keptStates({
    mode: "poll",
    tables: [{ ...table("a"), sync: every("30s", 30) }, { ...table("big", 2_000_000), sync: OFF }, table("changed", 10, [column("id"), column("added", "text")]), table("retired"), table("outgrown"), table("caught")],
    seed: async (run) => {
      // a copy in the older layout carries its primary key (`findRetired`)
      await run("CREATE TABLE public.retired (id BIGINT PRIMARY KEY)");
      for (const n of ["a", "big", "changed", "retired", "caught"]) { await run(copied(n)); await run(lastPoll(n)); }
      // copied, but a numeric outgrew its DECIMAL: its watermark is gone until it is copied again, wider
      await run(copied("outgrown"));
      await run(`INSERT INTO ${MASON_SCHEMA}.catch_up VALUES ('public.caught', 'after its whole read', now())`);
    },
  });
  const asOf = "2026-10-27T19:58:39.000Z";
  const now = Date.parse("2026-10-30T20:58:39.000Z");
  assert.deepEqual(withoutNext(bare(at(states, "a").kept)), { by: "poll", sync: every("30s", 30), syncedAt: asOf });
  // its promise: its interval plus the 60 s floor (no poll of it measured this run), and why it is late: not polled yet
  const promised = (k: unknown): unknown[] => { const p = k as { promisedSeconds?: number | null; lateWhy?: string | null }; return [p.promisedSeconds, p.lateWhy]; };
  assert.deepEqual(promised(at(states, "a").kept), [90, "it has not been polled since Mason started: it is polled at the next pass"]);
  // off promises nothing
  assert.deepEqual(promised(at(states, "big").kept), [null, null]);
  // its interval long past its last poll: due now (never a time before now)
  assert.ok(Date.parse(at(states, "a").kept!.nextAt!) >= Date.parse(asOf) + 30_000, "its next poll is due");
  assert.equal(keptText(at(states, "a"), now), "polled every 30s, last 3 days ago (2026-10-27 19:58:39 UTC)");
  // sync: off: copied, served, its age and the way to sync it said; no next poll, and no verdict of the run's own
  assert.deepEqual(bare(at(states, "big").kept), { by: "poll", sync: OFF, syncedAt: asOf, nextAt: null });
  assert.equal("unsynced" in at(states, "big"), false);
  assert.equal(keptText(at(states, "big"), now), "off: last synced 3 days ago (2026-10-27 19:58:39 UTC); mason sync public.big syncs it now");
  const pending: Array<[string, string]> = [
    ["changed", "its columns changed: it is read again whole, then caught up by one poll"],
    ["retired", "it is in an older Mason's layout, key order with an index: it is read again whole, then caught up by one poll"],
    ["outgrown", "a numeric value outgrew its synced DECIMAL column: it is read again whole, wider, then caught up by one poll"],
    ["caught", "it is caught up by one poll after its whole read first"],
  ];
  for (const [name, why] of pending) {
    const st = at(states, name);
    assert.equal(st.kept?.pending, why, name);
    // owed its one catch-up poll: EXPLAIN says it is being caught up, as mason status does (issue 834)
    if (name === "caught") { assert.equal(keptText(st, now), "Getting the changes made since it was last synced. You can query it meanwhile. (last synced 3 days ago (2026-10-27 19:58:39 UTC))"); continue; }
    assert.match(keptText(st, now), new RegExp(`^NOT kept current \\((last synced 3 days ago \\(2026-10-27 19:58:39 UTC\\)|never synced)\\): ${why.replace(/[.()]/g, "\\$&")}$`), name);
  }
});

test("a recopied copy's last copy is the instant the ledger holds, said in UTC whatever the machine's zone", async () => {
  const { states } = await keptStates({ mode: "recopy", tables: [table("a")], seed: async (run) => {
    await run("CREATE TABLE public.a (id BIGINT)");
    await run(`INSERT INTO ${MASON_SCHEMA}.copy_state VALUES ('public.a', 'copied', 10, 0, 1.0, '2026-10-27 19:00:00+00', NULL, '${JSON.stringify([column("id")])}')`);
  } });
  assert.deepEqual(bare(at(states, "a").kept), { by: "recopy", copiedAt: "2026-10-27T19:00:00.000Z", syncedAt: null });
  assert.equal(keptText(at(states, "a")), "kept current by reading it again whole, last synced 2026-10-27 19:00:00 UTC");
});

// A STREAMED TABLE BEING COMPACTED (issue 904): its changes are kept aside until the compaction ends, so EXPLAIN says
// so, as of when it was last synced, and FORMAT JSON still names the stream that keeps it current
test("EXPLAIN says a streamed table being compacted is as of its last sync, its changes applied when the compaction ends", () => {
  const { keptCurrentBy } = explainModule as unknown as { keptCurrentBy: (f: unknown) => string | null };
  const why = "it is being compacted, and the changes made since are applied when the compaction ends";
  const f = { source: "public.a", phase: "copied", rows: 10, error: null, rebuilding: "compact",
    kept: { by: "replication", slot: "s", state: "compacting", why, position: "0/16B3F28", lastCommit: null, notRunning: null, syncedAt: "2026-10-27T19:58:39.000Z" } };
  assert.equal(keptText(f, Date.parse("2026-10-27T19:59:39.000Z")),
    `streamed by logical replication (slot s), replicated, at 0/16B3F28, last synced 60 s ago (2026-10-27 19:58:39 UTC), no change applied this run; ${why}`);
  assert.equal(keptCurrentBy(f), "logical replication");
});


// MASON STATUS --JSON CARRIES THE SAME FACT (src/cli/run-server.ts runState): each added table's `kept` is the sync's
// state's, beside the `unsynced` and the stream's tables that its text renders (tableLines, streamLines) — one
// derivation, which the JSON and the text both read. Before, the run server mapped a copy's fields one by one and
// `kept` was not among them: an agent reading --json could not tell how a table was kept current, or why it was not.
// read from the module, not imported by name: the file loads at a commit without it (scripts/fails-without.ts)
const waitTable = (commands as unknown as { waitTable?: (t: RunState["tables"][number]) => Record<string, unknown> }).waitTable;
/** the run's context as runState reads it: the catalog the sync's tables are in, each one added in the sources file */
const runContext = (tables: readonly AddedTable[], changes: "poll" | "replication"): RunContext => ({
  source, facts: () => ({ version: 160000, versionText: "16", standby: false, tables, systemIdentifier: null }), warnings: [],
  replication: () => changes === "replication" ? { slot: "mason_x", publication: "mason_x", owned: true } : null, page: false, folder: () => null, root: os.tmpdir(), home: path.join(os.tmpdir(), "mason-no-such-home"), startedAt: Date.now(), version: "dev",
  users: { file: "", apiKey: "", database: "x", postgresUrl: "postgresql://127.0.0.1:5433/x" }, listener: { openSessions: () => ({ open: 0, byClient: [] }) },
  sources: () => ({ file: { name: "x", file: "/x/mason/sources/x.yml", kind: "postgres", url: { env: "DATABASE_URL" },
    tables: tables.map((t) => ({ name: t.table, table: t.source, columns: null, exclude: [], key: null })) }, problem: null }),
  duck: { file: path.join(os.tmpdir(), "mason-no-such-copy.db"), disk: () => ({ path: os.tmpdir(), freeBytes: null, projectedBytes: null }), restarts: () => [], requests: { days: 7 } },
}) as unknown as RunContext;
/** what mason status --json says of a sync (the run's /api/state, as the command reads it), and the sync's own states */
const statusOf = (t: Started, changes: "poll" | "replication") => withSync(t, async (sync) => {
  const states: CopyState[] = sync.state();
  const json = JSON.parse(JSON.stringify(runState(runContext(t.tables, changes), states, await sync.streamStatus()))) as RunState;
  return { states, json };
});

test("mason status --json says how each table is kept current as the sync derives it: the same fact its text renders, in poll and replication mode", async () => {
  const sameAsTheSync = (states: readonly CopyState[], json: RunState): void => {
    assert.equal(json.tables.length, states.length);
    for (const t of json.tables) {
      const st = states.find((s) => s.source === t.table)!;
      assert.ok(st.kept !== undefined, `${t.table}: the sync says how it is kept current`);
      assert.deepEqual(t.kept, st.kept, `${t.table}: --json's kept is the sync's state's`);
      // mason status --json (the run's state under its declared key) and mason wait --json carry it as it is
      assert.deepEqual((JSON.parse(jsonText(STATUS, { tables: json.tables })) as RunState).tables.find((x) => x.table === t.table)?.kept, st.kept, `${t.table}: mason status --json`);
      assert.ok(waitTable !== undefined, "mason wait --json's table (waitTable)");
      assert.deepEqual((JSON.parse(jsonText(WAIT, { tables: [waitTable(t)] })) as { tables: Array<{ kept?: unknown }> }).tables[0]!.kept, st.kept, `${t.table}: mason wait --json`);
    }
  };

  // POLL MODE: one polled, one whose sync is off, which the text says with its age from the same fact
  const pollTables = [{ ...table("a"), sync: every("30s", 30) }, { ...table("big", 2_000_000), sync: OFF }];
  const poll = await statusOf({ mode: "poll", tables: pollTables, seed: async (run) => { for (const n of ["a", "big"]) { await run(copied(n)); await run(lastPoll(n)); } } }, "poll");
  sameAsTheSync(poll.states, poll.json);
  const asOf = "2026-10-27T19:58:39.000Z";
  const by = (name: string) => poll.json.tables.find((t) => t.table === `public.${name}`)!;
  assert.deepEqual(withoutNext(bare(by("a").kept)), { by: "poll", sync: every("30s", 30), syncedAt: asOf });
  assert.deepEqual(bare(by("big").kept), { by: "poll", sync: OFF, syncedAt: asOf, nextAt: null });
  const lines = tableLines(poll.json, Date.parse("2026-10-30T20:58:39.000Z"));
  assert.match(lines.find((l) => l.startsWith("public.big"))!, /synced · sync: off, last synced 3 days ago — mason sync big syncs it now; sync: poll 5m on its entry polls it$/);
  // three days past its last poll at the moment the run answered: behind, by how much and why (src/cli/readiness.ts behindOf)
  assert.match(lines.find((l) => l.startsWith("public.a "))!, /synced · polled every 30s, last 3 days ago — behind by [^:]+: it has not been polled since Mason started: it is polled at the next pass$/);

  // REPLICATION MODE: streamed, and caught up by one poll first — the stream section's state and why are kept's
  const replTables = [table("a"), table("caught")];
  const repl = await statusOf({ mode: "replication", replication: replicationX, tables: replTables, seed: async (run) => {
    for (const n of ["a", "caught"]) { await run(copied(n)); await run(lastPoll(n)); }
    await run(`INSERT INTO ${MASON_SCHEMA}.catch_up VALUES ('public.caught', 'after its whole read', now())`);
    await run(slotAt);
  } }, "replication");
  sameAsTheSync(repl.states, repl.json);
  const stream = repl.json.stream;
  assert.ok(stream !== undefined, "replication mode: the stream");
  for (const t of repl.json.tables) {
    const k = t.kept!;
    assert.equal(k.by, "replication", t.table);
    const said: StreamStatus["tables"][number] = stream.tables.find((s) => s.table === t.table)!;
    assert.deepEqual([said.state, said.why], k.by === "replication" ? [k.state, k.why] : [], `${t.table}: the stream section says what kept says`);
  }
  assert.deepEqual(bare(repl.json.tables.find((t) => t.table === "public.caught")!.kept),
    { by: "replication", slot: "mason_x", state: "catching-up", why: "caught up by one poll after its whole read", position: "0/16B3F28", syncedAt: "2026-10-27T19:58:39.000Z", lastCommit: null, notRunning: "Mason is stopping" });
  assert.match(streamLines(stream).find((l) => l.startsWith("public.caught"))!, /getting the changes made/);
});

test("a table not copied now says so in kept itself — waiting for its copy, its copy failed — in poll, recopy and replication mode, never polled", async () => {
  // kept read alone (mason status --json) must never tell an agent that a table whose copy failed is polled: every text
  // reader checks the phase first, an agent reading kept may not
  const tables = [table("a"), table("waiting"), table("failed")];
  const seed = (...more: string[]) => async (run: (sql: string) => Promise<unknown>): Promise<void> => {
    await run(copied("a")); await run(lastPoll("a"));
    await run(copied("failed", [column("id")], "failed", "the source closed the connection"));
    for (const sql of more) await run(sql);
  };
  const keptBy = async (t: Started, changes: "poll" | "replication"): Promise<Record<string, unknown>> => {
    const { states, json } = await statusOf(t, changes);
    for (const s of states) assert.deepEqual(json.tables.find((x) => x.table === s.source)?.kept, s.kept, `${s.source}: --json's kept is the sync's`);
    // the text is phase-first, as it was
    assert.equal(keptText(at(states as KeptState[], "waiting")), "waiting for its first sync to start");
    assert.equal(keptText(at(states as KeptState[], "failed")), "its first sync failed: the source closed the connection");
    return Object.fromEntries(json.tables.map((x) => [x.table.replace(/^public\./, ""), x.kept]));
  };
  const poll = await keptBy({ mode: "poll", tables, seed: seed() }, "poll");
  const five = every("5s", 5);
  assert.deepEqual(Object.fromEntries(Object.entries(poll).map(([k, v]) => [k, withoutNext(bare(v as Kept))])), {
    a: { by: "poll", sync: five, syncedAt: "2026-10-27T19:58:39.000Z" },
    waiting: { by: "poll", sync: five, syncedAt: null, pending: "it waits for its first sync: it joins once synced and caught up by one poll" },
    failed: { by: "poll", sync: five, syncedAt: null, pending: "its first sync failed (the source closed the connection): it joins once synced and caught up by one poll" },
  });
  // a table not kept current now has no next poll
  assert.deepEqual([(poll.waiting as Kept).nextAt, (poll.failed as Kept).nextAt], [null, null]);
  const recopy = await keptBy({ mode: "recopy", tables, seed: seed() }, "poll");
  assert.deepEqual([bare(recopy.waiting as object), bare(recopy.failed as object)], [
    { by: "recopy", copiedAt: null, syncedAt: null, pending: "it waits for its first sync: it is kept current once synced" },
    { by: "recopy", copiedAt: (recopy.failed as { copiedAt: string | null }).copiedAt, syncedAt: null, pending: "its first sync failed (the source closed the connection): it is kept current once synced" },
  ]);
  assert.equal("pending" in (recopy.a as object), false, "a copied table copied again whole is kept current");
  const repl = await keptBy({ mode: "replication", replication: replicationX, tables, seed: seed(slotAt) }, "replication");
  assert.deepEqual([repl.waiting, repl.failed].map((k) => { const r = k as { state: string; why: string | null }; return [r.state, r.why]; }), [
    ["waiting", "it waits for its first sync: it joins once synced and caught up by one poll"],
    ["waiting", "its first sync failed (the source closed the connection): it joins once synced and caught up by one poll"],
  ]);
});

// THE PASS LOOP'S TIMER (src/duck/sync.ts `nextPassDelay`, `rearm`; the review of issue 33's PR 1): a real Sync over a
// seeded ledger, its private schedule read and driven as the run drives it — the source is never reached (`attach`
// refuses at once) and no pass runs (a timer set is read, then cleared)
type Schedule = {
  nextPassDelay(): number | null; followUp(source: string): void; attach(): Promise<void>;
  stopped: boolean; timer: TimerAt | null; due: Map<string, number>; behind: Map<string, { why: string }>;
  queued: Map<string, unknown>; rebuildingNow: { source: string; kind: string; since: number } | null;
};
const scheduleOf = (s: SyncClass): Schedule => s as unknown as Schedule;
/** the sync's timer, read and cleared (null: none set), so no pass it would run ever starts */
const takeTimer = (s: Schedule): TimerAt | null => { const t = s.timer; t?.cancel(); s.timer = null; return t; };
const polledUnder = (n: string, sync: string): string =>
  `INSERT INTO ${MASON_SCHEMA}.poll_state (source, snapshot, polled_at, sync) VALUES ('public.${n}', '100:100:', '2026-10-27 19:58:39+00', '${sync}')`;

test("a table being caught up, queued or rebuilt is not due to a pass: the loop waits for its catch-up, never runs every few ms polling nothing", async () => {
  await withSync({ mode: "poll", tables: [{ ...table("a"), sync: every("30s", 30) }], seed: async (run) => { await run(copied("a")); await run(lastPoll("a")); } }, async (sync) => {
    const s = scheduleOf(sync);
    assert.equal(s.nextPassDelay(), 0, "copied and its interval long past: a pass at once");
    s.behind.set("public.a", { why: "after its whole read" });
    assert.equal(s.nextPassDelay(), 5_000, "owed its catch-up and nothing queued it: a pass after the interval, to queue it");
    s.queued.set("public.a", { kind: "catch-up" });
    assert.equal(s.nextPassDelay(), null, "its catch-up queued: that polls it, then times the next pass (counted as due, a pass every few ms polled nothing)");
    s.queued.clear();
    s.rebuildingNow = { source: "public.a", kind: "catch-up", since: Date.now() };
    assert.equal(s.nextPassDelay(), null, "its catch-up running: the same");
    s.rebuildingNow = null;
    s.behind.clear();
  });
});

test("mason sync of a table being read again says why, never that its first sync has not finished", async () => {
  await withSync({ mode: "poll", tables: [table("a")], seed: async (run) => { await run(copied("a")); await run(lastPoll("a")); } }, async (sync) => {
    const s = sync as unknown as { stopped: boolean; copiedAs: Map<string, string>; snapshots: Map<string, unknown> };
    s.stopped = false;
    const key = s.copiedAs.get("public.a")!;
    s.copiedAs.set("public.a", "other columns");
    await assert.rejects(sync.pollNow(["public.a"]), { message: "public.a is being read again whole (its columns changed): mason wait waits for it" });
    s.copiedAs.set("public.a", key);
    s.snapshots.delete("public.a");
    await assert.rejects(sync.pollNow(["public.a"]), { message: "public.a is being read again whole (a numeric value outgrew its synced DECIMAL column): mason wait waits for it" });
  });
});

test("each table's state says why mason sync of it is refused now, in the words pollNow refuses with, or null when it runs (the page's Sync now, issue 812)", async () => {
  const names = ["a", "b", "c", "d", "e", "f", "g", "h", "i"];
  await withSync({ mode: "poll", tables: names.map((n) => table(n)),
    seed: async (run) => { for (const n of ["a", "d", "e", "f", "g", "h", "i"]) { await run(copied(n)); await run(lastPoll(n)); } await run(copied("c", [column("id")], "failed", "could not read the next chunk")); } }, async (sync, _logged, events) => {
    type Inner = { stopped: boolean; attach(): Promise<void>; states: Map<string, CopyState>; copiedAs: Map<string, string>; snapshots: Map<string, unknown>;
      retired: Map<string, { layout: string; short: string }>; behind: Map<string, { why: string }>; rebuildingNow: { source: string; kind: string; since: number } | null };
    const s = sync as unknown as Inner;
    s.stopped = false;
    s.attach = async () => { throw new Error("no source in this test"); };
    try {
      // b: waiting for its first sync (never seeded); c: its first sync failed; d: copying; e: its columns changed;
      // f: a numeric outgrew its column; g: in a retired layout; h: being caught up; i: being read again whole now
      s.states.set("public.d", { ...s.states.get("public.d")!, phase: "copying" });
      s.copiedAs.set("public.e", "other columns");
      s.snapshots.delete("public.f");
      s.retired.set("public.g", { layout: "stored in key order with its index (an older layout)", short: "in an older layout" });
      s.behind.set("public.h", { why: "after its whole read" });
      s.rebuildingNow = { source: "public.i", kind: "copy", since: Date.now() };
      const refusalOf = async (n: string): Promise<string | null> => {
        try { await sync.pollNow([`public.${n}`]); return null; }
        catch (e) { return e instanceof syncModule.PollRefused ? e.message : null; }
      };
      const states = sync.state();
      const json = JSON.parse(JSON.stringify(runState(runContext([...names.map((n) => table(n)), table("zz")], "poll"), states, null))) as RunState & { tables: { table: string; syncRefusal?: string | null }[] };
      for (const n of [...names, "zz"]) {
        // the check POST /api/sync answers at once, before any sync starts (issue 1007): pollNow's own refusal, the same words
        const asked = sync.pollRefusal([`public.${n}`])?.message ?? null;
        const refused = await refusalOf(n);
        assert.equal(asked, refused, `public.${n}: refused as it is asked exactly as pollNow refuses`);
        if (n === "a") assert.equal(refused, null, "a copied table, current: mason sync runs it (here it fails on the source, never refused)");
        else assert.ok(refused !== null, `public.${n} is refused`);
        if (n !== "zz") assert.equal(states.find((x) => x.source === `public.${n}`)!.syncRefusal, refused, `public.${n}: the state's reason is pollNow's refusal`);
        assert.equal(json.tables.find((x) => x.table === `public.${n}`)!.syncRefusal, refused, `public.${n}: /api/state says it as pollNow refuses`);
      }
      assert.match(states.find((x) => x.source === "public.b")!.syncRefusal!, /^public\.b is not synced yet \(its first sync has not finished\)/);
      assert.match(states.find((x) => x.source === "public.c")!.syncRefusal!, /^public\.c is not synced yet \(its first sync failed: could not read the next chunk\)/);
      assert.match(states.find((x) => x.source === "public.e")!.syncRefusal!, /^public\.e is being read again whole \(its columns changed\)/);
      assert.match(states.find((x) => x.source === "public.h")!.syncRefusal!, /^public\.h is being caught up by one poll after its whole read/);
      // A SYNC BY HAND THAT FAILED IS AN EVENT, as one that ran is (`synced`): its reason is the ledger's, never only an
      // answer no one may hold (issue 1007); a refusal is none (nothing ran)
      assert.deepEqual(events.filter((e) => e.kind === "sync_failed").map((e) => [e.table, e.message]), [["public.a", "sync by hand failed: no source in this test"]]);
      assert.equal(sync.pollRefusal(["public.a", "public.b"])?.message, sync.pollRefusal(["public.b"])?.message, "one table refused refuses the sync");
      // A SYNC OF IT RUNNING OR WAITING TO START IS `busy` (the owner, on issue 1007: never queued for another read): its
      // first sync, a whole read again, a catch-up, a retired layout's read again; a failed first sync is not
      const codeOf = (n: string): string | undefined => sync.pollRefusal([`public.${n}`])?.code;
      assert.deepEqual(["b", "c", "d", "e", "f", "g", "h", "i"].map((n) => [n, codeOf(n)]),
        [["b", "busy"], ["c", "nothing_yet"], ["d", "busy"], ["e", "busy"], ["f", "busy"], ["g", "busy"], ["h", "busy"], ["i", "busy"]]);
      // the run's own read, which mason wait waits for, as each says: followed by mason wait
      assert.deepEqual(["b", "d", "e", "f", "g", "h", "i"].map((n) => [n, sync.pollRefusal([`public.${n}`])?.follow]), ["b", "d", "e", "f", "g", "h", "i"].map((n) => [n, "wait"]));
      type More = { scheduledNow: Set<string>; reshaping: Map<string, Promise<void>>; scheduledPolls: Map<string, { startedAt: number; found: unknown }> };
      const x = s as unknown as More;
      // ITS POLL QUEUED IN THE PASS RUNNING NOW: busy until that poll ends, never polled again behind it
      x.scheduledNow.add("public.a");
      const queued = sync.pollRefusal(["public.a"]);
      assert.deepEqual([queued?.code, queued?.message, queued?.follow], ["busy", "public.a is being synced now, on its schedule (polled every 5s): it is current when that ends", null]);
      await assert.rejects(sync.pollNow(["public.a"]), { message: queued?.message });
      assert.equal(sync.state().find((y) => y.source === "public.a")!.syncRefusal, queued?.message, "the page's Sync now is offered disabled meanwhile, with the reason");
      x.scheduledNow.delete("public.a");
      // ITS COLUMNS BEING READ AGAIN (issue 977): busy as it is asked, and pollNow agrees
      x.reshaping.set("public.a", new Promise<void>(() => undefined));
      const reshaped = sync.pollRefusal(["public.a"]);
      assert.deepEqual([reshaped?.code, reshaped?.follow, reshaped?.message], ["busy", "wait", "public.a's columns changed on the database: they are being read again, and it is synced again whole with them — mason wait waits for it"]);
      await assert.rejects(sync.pollNow(["public.a"]), { message: reshaped?.message });
      x.reshaping.delete("public.a");
      // A SYNC BY HAND QUEUED BEHIND A PASS THAT POLLED IT, that poll begun after it was asked: answered by that poll, no
      // second read (here a read fails: the source is not there), and said as a sync by hand
      const found = { table: "public.a", added: 4, updated: 0, deleted: 1, rows: 9, ms: 12 };
      x.scheduledPolls.set("public.a", { startedAt: performance.now() + 60_000, found });
      const before = events.length;
      assert.deepEqual((await sync.pollNow(["public.a"])).tables, [found]);
      assert.deepEqual(events.slice(before).map((e) => [e.kind, e.message]), [["synced", "synced by hand (by its poll on schedule, which began as it was asked): 4 added, 0 updated, 1 deleted, 9 rows now · 12 ms"]]);
      // one begun before it was asked is no answer: the table is read again (and here that read fails)
      x.scheduledPolls.set("public.a", { startedAt: performance.now() - 60_000, found });
      await assert.rejects(sync.pollNow(["public.a"]), /no source in this test/);
      x.scheduledPolls.delete("public.a");
    } finally { s.stopped = true; }
  });
  // a run that reads every table again whole: every table refused, in the one sentence
  await withSync({ mode: "recopy", tables: [table("a")], seed: async (run) => { await run(copied("a")); await run(lastPoll("a")); } }, async (sync) => {
    (sync as unknown as { stopped: boolean }).stopped = false;
    const refused = await sync.pollNow(["public.a"]).then(() => null, (e: Error) => e.message);
    assert.match(refused ?? "", /MASON_DUCK_SYNC=recopy/);
    assert.equal(sync.state()[0]!.syncRefusal, refused);
    assert.equal(sync.pollRefusal(["public.a"])?.message, refused, "refused as it is asked");
    (sync as unknown as { stopped: boolean }).stopped = true;
  });
});

test("a table out of its copy is polled from then on: the timer is set again after its catch-up, and after a mason sync that held the pass slot", async () => {
  await withSync({ mode: "poll", tables: [{ ...table("a"), sync: every("30s", 30) }, { ...table("b"), sync: OFF }],
    seed: async (run) => { for (const n of ["a", "b"]) { await run(copied(n)); await run(lastPoll(n)); } } }, async (sync) => {
    const s = scheduleOf(sync);
    s.stopped = false;
    s.attach = async () => { throw new Error("no source in this test"); };
    try {
      // a's catch-up ended with no pass running and no timer (the last pass ended while a copied): followUp times one
      s.due.set("public.a", Date.now() + 3_600_000);
      assert.equal(takeTimer(s), null);
      s.followUp("public.a");
      assert.notEqual(takeTimer(s), null, "the next pass timed for a's next poll");
      // mason sync b held the pass slot while a came out of its catch-up: its end times the next pass, replacing an
      // earlier timer (a's next poll moved: the old one would run a pass that polls nothing)
      const stale = syncModule.timerAt(Date.now() + 7_200_000, () => undefined);
      s.timer = stale;
      await assert.rejects(sync.pollNow(["public.b"]), /no source in this test/);
      // the slot's release runs after the poll's failure reaches the caller: a turn later
      await new Promise((r) => setImmediate(r));
      const after = takeTimer(s);
      stale.cancel();
      assert.ok(after !== null && after !== stale, "mason sync's end set the timer again, from the state then");
    } finally { takeTimer(s); s.stopped = true; }
  });
});

test("a sync changed is a catch-up by one poll, said once, beside the stream as in a polled project, and into replication; with its columns changed too, no catch-up is promised", async () => {
  const seed = async (run: (sql: string) => Promise<unknown>): Promise<void> => { await run(copied("a")); await run(polledUnder("a", "poll 5m")); };
  const switched = (lines: readonly string[]) => lines.filter((l) => / sync: .* → /.test(l));
  assert.deepEqual(switched(await startLine({ mode: "poll", tables: [{ ...table("a"), sync: every("30s", 30) }], seed })),
    ["public.a: sync: poll 5m → poll 30s: its synced data is kept, and caught up by one poll now"], "changed by hand while Mason was down: seen at the start");
  // in a project that streams, a polled table is polled beside the stream: the same catch-up, said the same
  assert.deepEqual(switched(await startLine({ mode: "replication", replication: replicationX, tables: [{ ...table("a"), sync: every("30s", 30) }], seed })),
    ["public.a: sync: poll 5m → poll 30s: its synced data is kept, and caught up by one poll now"], "a polled table beside the stream");
  // into replication: the copy kept, caught up by one poll, then streamed (its changes held from before that poll)
  assert.deepEqual(switched(await startLine({ mode: "replication", replication: replicationX, tables: [{ ...table("a"), sync: { mode: "replication" } }], seed })),
    ["public.a: sync: poll 5m → replication: its synced data is kept, and caught up by one poll now, then streamed"], "poll → replication, changed while Mason was down");
  assert.deepEqual(switched(await startLine({ mode: "poll", tables: [{ ...table("a", 10, [column("id"), column("added", "text")]), sync: every("30s", 30) }], seed })), [],
    "its columns changed too: it is copied again (said as such), never 'its copy is kept'");
});

test("a sync changed is recorded as the sync's event of its table, in the words its log line says: the history keeps what a table's sync was", async () => {
  const seed = async (run: (sql: string) => Promise<unknown>): Promise<void> => { await run(copied("a")); await run(polledUnder("a", "poll 5m")); };
  const changed = (t: Started) => withSync(t, async (_sync, _logged, events) => events.filter((e) => e.kind !== "full_sync" && e.kind !== "recovered"));
  assert.deepEqual(await changed({ mode: "poll", tables: [{ ...table("a"), sync: every("30s", 30) }], seed }),
    [{ kind: "sync_changed", table: "public.a", message: "sync: poll 5m → poll 30s: its synced data is kept, and caught up by one poll now" }]);
  assert.deepEqual(await changed({ mode: "replication", replication: replicationX, tables: [{ ...table("a"), sync: { mode: "replication" } }], seed }),
    [{ kind: "sync_changed", table: "public.a", message: "sync: poll 5m → replication: its synced data is kept, and caught up by one poll now, then streamed" }], "into replication");
  assert.deepEqual(await changed({ mode: "poll", tables: [{ ...table("a"), sync: every("5m", 300) }], seed }), [], "the same sync: no event");
  // the kind is one the events' readers know: the CLI's --events, the web page's Kind filter (held equal to it)
  assert.ok((EVENT_KINDS as readonly string[]).includes("sync_changed"));
});

test("a table just copied says its copy's age at once, never 'never synced' until the next pass reads the ledger again", async () => {
  await withSync({ mode: "poll", tables: [{ ...table("a"), sync: every("30s", 30) }], seed: async (run) => {
    // the side table a copy built, ready to be swapped in (src/duck/sync.ts swap)
    await run("CREATE TABLE public.a__mason_copy (id BIGINT)");
    await run("CREATE TABLE public.a (id BIGINT)");
    await run(`INSERT INTO ${MASON_SCHEMA}.copy_state VALUES ('public.a', 'copied', 0, 0, 1.0, now(), NULL, '${JSON.stringify([column("id")])}')`);
  } }, async (sync) => {
    const swap = (sync as unknown as { swap(t: AddedTable, side: string, o: { snapshot: string | null; behind: string | null }): Promise<void> }).swap.bind(sync);
    const kept = () => sync.state().find((x) => x.source === "public.a")!.kept as Kept;
    assert.equal(kept().syncedAt, null, "before its copy: never synced");
    await swap({ ...table("a"), sync: every("30s", 30) }, "public.a__mason_copy", { snapshot: "100:100:", behind: "after its whole read" });
    const k = kept();
    assert.ok(typeof k.syncedAt === "string" && Date.now() - Date.parse(k.syncedAt) < 60_000, `synced as of its copy: ${JSON.stringify(k)}`);
    const line = tableLines(runState(runContext([{ ...table("a"), sync: every("30s", 30) }], "poll"), sync.state(), null) as RunState).find((l) => l.startsWith("public.a"))!;
    // swapped in and owed its one catch-up poll: being caught up, never NOT kept current (issue 834)
    assert.match(line, /· Getting the changes made since it was last synced\. You can query it meanwhile\. \(last synced \d+ s ago\)$/, line);
    assert.equal(sync.state().find((x) => x.source === "public.a")!.behind, "after its whole read");
    assert.doesNotMatch(line, /never synced/);
  });
});

test("replication the database will not set up is said on the replicated table's line with the line that polls it, never a bare error (a slot it cannot make, a role)", async () => {
  // a database at wal_level = replica: the source reachable, the slot refused with Postgres's own words (the review's run)
  await withSync({ mode: "poll", replication: replicationX, tables: [{ ...table("a"), sync: { mode: "replication" } }],
    seed: async (run) => { await run("CREATE TABLE public.a (id BIGINT)"); await run(copied("a")); await run(lastPoll("a")); } }, async (sync) => {
    const inner = sync as unknown as { pass(): Promise<void>; prepareReplication(): Promise<void>; attach(): Promise<void>; detach(): Promise<void> };
    inner.prepareReplication = async () => { throw new Error("ERROR: logical decoding requires wal_level >= logical"); };
    inner.attach = async () => undefined;
    inner.detach = async () => undefined;
    await assert.rejects(inner.pass.bind(sync)(), /logical decoding requires wal_level >= logical/);
    const a = sync.state().find((s) => s.source === "public.a")!;
    assert.equal(a.phase, "copied", "its copy still served");
    assert.equal(a.error, "replication: ERROR: logical decoding requires wal_level >= logical — public.a is NOT kept current until it is fixed: " +
      "give its entry sync: poll <interval> (poll 5m) in the sources file to poll it instead");
    // its line says it, as mason status reads kept
    assert.match(keptText(a as KeptState), /give its entry sync: poll <interval> \(poll 5m\) in the sources file to poll it instead/);
  });
});

test("a synced table the catalog cannot hold is not served and says why, and every other table is served (issue 1197)", { timeout: 120_000 }, async () => {
  // a column of oid8, Postgres 19's, which the catalog's Postgres lacks: synced, and held as text in the synced data
  const odd = [column("id"), column("o", "oid8")];
  const lines: string[] = [];
  const catalog = new PgCatalog({ database: "x", tables: [] }, { log: (l) => lines.push(l) });
  try {
    await withSync({
      mode: "poll", tables: [table("fine"), table("odd", 10, odd)],
      seed: async (run) => {
        await run(copied("fine")); await run(polled("fine"));
        await run(`CREATE TABLE public.odd (id BIGINT, o VARCHAR)`);
        await run(copied("odd", odd).replace(/^CREATE TABLE IF NOT EXISTS public\."odd" \([^)]*\); /, "")); await run(polled("odd"));
      },
    }, async (sync) => {
      const use = (sync as unknown as { useCatalogProbe?: (p: (s: PgSchema) => Promise<ReadonlyMap<string, string>>) => Promise<void> }).useCatalogProbe;
      assert.ok(use !== undefined, "the sync asks the catalog which tables it holds");
      await use.call(sync, (s) => catalog.probe(s));
      assert.deepEqual(sync.schema().tables.map((t) => t.name), ["fine"], lines.join("\n"));
      const state = new Map(sync.state().map((s) => [s.source, s]));
      assert.equal(syncStateOf(state.get("public.fine")), "synced");
      assert.equal(syncStateOf(state.get("public.odd")), "failed");
      const why = "it is not served: its column o has a type Mason cannot serve yet (oid8). Leave the column out with exclude: [o] on its entry in the sources file";
      assert.equal(state.get("public.odd")?.error, why);
      // mason wait and mason status read it as a failure with its way out, never as synced and served
      const r = readiness({ tables: [{ table: "public.fine", added: true, copy: { phase: "copied" }, sync: { state: "synced" } },
        { table: "public.odd", added: true, error: why, copy: { phase: "copied" }, sync: { state: syncStateOf(state.get("public.odd")) } }] } as unknown as Pick<RunState, "tables">);
      assert.deepEqual(r, { ready: false, failed: [`public.odd: ${why}`], waiting: [] });
      // a query of it is told why, never that it joins the catalog in a moment
      assert.equal(missingRelationHint("odd", sync.state()), `public.odd is synced, but ${why}`);
      assert.ok(!lines.some((l) => /could not start|DuckDB/.test(l)), lines.join("\n"));
      // the catalog was not up before the check, so it is not kept up for nobody
      assert.equal(catalog.started, false);
    });
  } finally { await catalog.stop(); }
});

test("ten tables of ordinary types added one at a time are each served with no start of the catalog: its facts decide the check (issue 1206)", { timeout: 300_000 }, async () => {
  const names = Array.from({ length: 10 }, (_, i) => `t${i}`);
  const columns = [column("id"), column("v", "text")];
  const lines: string[] = [];
  const catalog = new PgCatalog({ database: "x", tables: [] }, { log: (l) => lines.push(l) });
  const starts = (): number => lines.filter((l) => l.startsWith("catalog: PGlite started in")).length;
  try {
    await withSync({
      mode: "poll", tables: [table("base", 10, columns)],
      seed: async (run) => { for (const n of ["base", ...names]) { await run(copied(n, columns)); await run(polled(n)); } },
    }, async (sync) => {
      const use = (sync as unknown as { useCatalogProbe: (p: (s: PgSchema) => Promise<ReadonlyMap<string, string>>) => Promise<void> }).useCatalogProbe;
      // the first check reads the catalog's facts, at a start
      await use.call(sync, (s) => catalog.probe(s));
      assert.deepEqual(sync.schema().tables.map((t) => t.name), ["base"]);
      const first = starts();
      for (let i = 1; i <= names.length; i++) {
        await sync.setTables([table("base", 10, columns), ...names.slice(0, i).map((n) => table(n, 10, columns))]);
        assert.deepEqual(sync.schema().tables.map((t) => t.name), ["base", ...names.slice(0, i)], "served once the check answers");
      }
      assert.equal(starts() - first, 0, `no start for the ten tables added:\n${lines.join("\n")}`);
      assert.equal(catalog.started, false);
    });
  } finally { await catalog.stop(); }
});

test("a check of the tables that fails serves no table it never saw held, says why on its line, keeps serving the ones it held, and is made again on its own until it answers (issue 1206)", { timeout: 60_000 }, async () => {
  await withSync({
    mode: "poll", tables: [table("a")], options: { catalogRetryMs: 1_000 },
    seed: async (run) => { for (const n of ["a", "b"]) { await run(copied(n)); await run(polled(n)); } },
  }, async (sync, logged) => {
    // a running sync, its passes held (they would reach for a source there is none of): only the check's own schedule runs
    const inner = sync as unknown as { stopped: boolean; kick: () => void };
    inner.kick = () => undefined;
    inner.stopped = false;
    let fails = false, checks = 0;
    const use = (sync as unknown as { useCatalogProbe: (p: (s: PgSchema) => Promise<ReadonlyMap<string, string>>) => Promise<void> }).useCatalogProbe;
    await use.call(sync, async () => { checks++; if (fails) throw new Error("the catalog could not start: its worker exited"); return new Map(); });
    assert.deepEqual(sync.schema().tables.map((t) => t.name), ["a"]);
    try {
      // FAIL CLOSED: the check cannot tell, so the table added is not served; the one held before still is
      fails = true;
      await sync.setTables([table("a"), table("b")]);
      assert.deepEqual(sync.schema().tables.map((t) => t.name), ["a"]);
      const state = new Map(sync.state().map((s) => [s.source, s]));
      assert.equal(syncStateOf(state.get("public.a")), "synced");
      assert.equal(state.get("public.b")?.error, "it is not served: the catalog could not check it yet (the catalog could not start: its worker exited). Mason checks it again in 1 s");
      assert.equal(syncStateOf(state.get("public.b")), "failed");
      // made again on its own, nothing else rebuilding the catalog (a sync: off table's add): still failing, it waits twice as long
      const at = checks;
      await until(() => checks > at, 10_000);
      await until(() => logged.some((l) => l.includes("it is checked again in 2 s")), 10_000);
      assert.match(sync.state().find((s) => s.source === "public.b")?.error ?? "", /Mason checks it again in 2 s$/);
      // and once the catalog answers, it serves the table, with no change of the tables to set it off
      fails = false;
      await until(() => sync.schema().tables.length === 2, 15_000);
      assert.deepEqual(sync.schema().tables.map((t) => t.name), ["a", "b"]);
      assert.equal(sync.state().find((s) => s.source === "public.b")?.error, null);
    } finally {
      inner.stopped = true;
      await sync.stop();
    }
  });
});

/** waits until `done` holds, checked every 50 ms, failing past `ms` */
async function until(done: () => boolean, ms: number): Promise<void> {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) throw new Error(`not done within ${ms} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test("a table whose entry the run cannot take is held alone: not synced, its synced data served, its line saying why; the others kept current, and it is let go once its entry is fixed (issue 1074)", async () => {
  const why = "public.b is not synced: mason/sources/app.yml: tables.b.columns: public.b has no column x. Mason holds the table and serves its synced data as it was.";
  await withSync({ mode: "poll", tables: [table("a"), table("b")], seed: async (run) => { for (const n of ["a", "b"]) { await run(copied(n)); await run(polled(n)); } } }, async (sync, logged, events) => {
    // the option read through a cast: the file loads at a commit without it (scripts/fails-without.ts)
    await (sync.setTables as (t: AddedTable[], o: { held: ReadonlyMap<string, string> }) => Promise<void>).call(sync, [table("a"), table("b")], { held: new Map([["public.b", why]]) });
    const state = (s: string) => sync.state().find((x) => x.source === s)!;
    assert.deepEqual([state("public.b").phase, state("public.b").error], ["copied", why], "its synced data served, its line saying why");
    assert.equal(state("public.a").error, null, "the other table is not held");
    // its line's own words: a synced table held, never one waiting for its first sync (the review of PR 1091)
    assert.equal((state("public.b").kept as { pending?: string } | undefined)?.pending, "it is held, and serves its synced data as it was: its line says why, and what syncs it again");
    assert.equal(sync.pollRefusal(["public.b"])?.message, why, "a sync by hand of it is refused with why");
    assert.equal(sync.pollRefusal(["public.a"]), null, "the other is synced by hand");
    assert.ok(logged.includes(`public.b: ${why}`), logged.join("\n"));
    assert.ok(events.some((e) => e.table === "public.b" && e.message === why), "said as an event");
    // its entry fixed: let go, and synced again
    await sync.setTables([table("a"), table("b")]);
    assert.equal(state("public.b").error, null);
    assert.equal(sync.pollRefusal(["public.b"]), null);
    assert.ok(logged.includes("public.b: its columns are placed again, so it is synced again"), logged.join("\n"));
  });
});
