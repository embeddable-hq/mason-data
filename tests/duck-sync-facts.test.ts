/**
 * WHAT THE SYNC SAYS OF EACH COPY BETWEEN TWO COPIES (src/duck/sync.ts `CopyState.rows`, `synced`; mason status, the
 * plan's "Status" and "Tables"): a copy's rows are its rows after EVERY stream batch — they were counted at most every
 * 5 s, so the batches after a count were missing from it until another batch came — and kept in the ledger in the
 * batch's own transaction; when it was last brought current and how is read back at a start and moved by every batch;
 * a copy current again after a failure is an event (src/duck/events.ts). Offline: a real Sync over a DuckDB file whose
 * ledger is seeded, stopped before its tables are set (its pass would attach a source there is none of), and the
 * stream's batches handed to it as the stream hands them (`applyStreamed`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DuckStore, MASON_SCHEMA } from "../src/duck/store.ts";
import { Sync, type AddedTable } from "../src/duck/sync.ts";
import { noCounts, type TableChanges } from "../src/duck/stream.ts";
import type { Source } from "../src/cli/preflight.ts";

const columns = [{ name: "id", type: "bigint", notNull: true, comment: null }, { name: "v", type: "text", notNull: false, comment: null }];
const T: AddedTable = { source: "public.t", schema: "public", table: "t", key: ["id"], columns, foreignKeys: [], bytes: 0, rows: 10 };
// a source nothing listens on: never reached, the sync is stopped before anything would connect
const source = { url: "postgresql://x@127.0.0.1:1/x", remote: false, host: "127.0.0.1", port: 1, database: "x", user: "x", password: "", sslmode: "disable" } as unknown as Source;
const replication = { slot: "mason_x", publication: "mason_x", owned: true };

/** a batch of the stream for public.t: rows by id (a value: written whole; null: deleted), and a TRUNCATE first */
function batch(rows: Record<string, string | null>, truncated = false): Map<string, TableChanges> {
  const keys: TableChanges["keys"] = new Map();
  for (const [id, v] of Object.entries(rows)) keys.set(JSON.stringify([id]), { key: [id], change: v === null ? { kind: "delete" } : { kind: "row", values: [id, v] } });
  return new Map([["public.t", { stay: null, truncated, keys, counts: { ...noCounts(), inserts: Object.keys(rows).length } }]]);
}

/** the batch as the stream decodes it: of the table's stay in the stream now (`StreamedTable.stay`) */
function decoded(sync: Sync, b: Map<string, TableChanges>): Map<string, TableChanges> {
  const s = sync as unknown as { refreshStreamed: () => void; streamed: ReadonlyMap<string, { stay: number }> };
  s.refreshStreamed();
  for (const [name, c] of b) c.stay = s.streamed.get(name)?.stay ?? null;
  return b;
}

interface Run {
  store: DuckStore; sync: Sync; events: Array<{ kind: string; table: string | null; message: string }>;
  st: () => Record<string, unknown>; apply: (b: Map<string, TableChanges>, lsn: bigint) => Promise<void>;
  /** the copy's rows: as the sync has them, as its ledger has them, as DuckDB counts them */
  rows: () => Promise<number[]>;
}

/** A sync over a file a run before this one left: public.t copied two hours ago (10 rows), polled one hour ago, the
 *  stream's last batch half an hour ago — and the stream failed since (the table's error). */
async function aRun(body: (r: Run) => Promise<void>): Promise<void> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mason-sync-facts-"));
  const store = await DuckStore.open(path.join(dir, "duck.db"), () => undefined, { memoryLimit: "256MB" });
  try {
    const events: Run["events"] = [];
    const open = async (): Promise<Sync> => {
      const s = new Sync(store, source, "x", () => undefined, 5_000, "replication", replication, { onEvent: (e) => { events.push(e); } });
      await s.open();
      return s;
    };
    await (await open()).stop();
    const w = (sql: string) => store.writer.run(sql);
    await w("CREATE TABLE public.t (id BIGINT, v VARCHAR)");
    await w("INSERT INTO public.t SELECT i, 'v' || i FROM range(1, 11) r(i)");
    await w(`INSERT INTO ${MASON_SCHEMA}.copy_state VALUES ('public.t', 'copied', 10, 0, 3.5, now() - INTERVAL 2 HOUR, 'replication: the slot is in use', '${JSON.stringify(columns)}')`);
    await w(`INSERT INTO ${MASON_SCHEMA}.poll_state (source, snapshot, polled_at) VALUES ('public.t', '100:100:', now() - INTERVAL 1 HOUR)`);
    await w(`INSERT INTO ${MASON_SCHEMA}.stream_state VALUES ('mason_x', '0/10', now() - INTERVAL 30 MINUTE)`);
    const sync = await open();
    await sync.stop();
    await sync.setTables([T]);
    const st = (): Record<string, unknown> => sync.state()[0] as unknown as Record<string, unknown>;
    const apply = (b: Map<string, TableChanges>, lsn: bigint): Promise<void> =>
      (sync as unknown as { applyStreamed: (b: Map<string, TableChanges>, lsn: bigint, at: Date) => Promise<void> }).applyStreamed(decoded(sync, b), lsn, new Date());
    const one = async (sql: string): Promise<number> => Number((await store.writer.runAndReadAll(sql)).getRowsJS()[0]![0]);
    const rows = async (): Promise<number[]> => [Number(st().rows), await one(`SELECT "rows" FROM ${MASON_SCHEMA}.copy_state WHERE source = 'public.t'`), await one("SELECT count(*) FROM public.t")];
    await body({ store, sync, events, st, apply, rows });
  } finally {
    await store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("a copy's rows are its rows after every stream batch, the one right after another too, kept in the ledger with the batch", async () => {
  await aRun(async ({ st, apply, rows }) => {
    // two inserts, an update of an existing row and a delete: 10 + 2 - 1
    await apply(batch({ 11: "new", 12: "new", 5: "changed", 1: null }), 0x20n);
    assert.deepEqual(await rows(), [11, 11, 11]);
    assert.equal(st().error, null, "a batch applied clears the stream's failure");
    // the next batch at once: counted too (it was counted at most every 5 s)
    await apply(batch({ 13: "new" }), 0x30n);
    assert.deepEqual(await rows(), [12, 12, 12], "a batch right after another is in the count");
    await apply(batch({ 13: null, 14: null }), 0x40n);
    assert.deepEqual(await rows(), [11, 11, 11], "a delete of a key the copy lacks removes nothing");
    await apply(batch({ 100: "after" }, true), 0x50n);
    assert.deepEqual(await rows(), [1, 1, 1], "a TRUNCATE, then a row");
  });
});

test("a copy's last sync is read back at a start and moved by every batch; current again after a failure is one event", async () => {
  await aRun(async ({ st, apply, events }) => {
    const synced = (): { at: string; seconds: number | null; by: string } | undefined => st().synced as never;
    // read back at the start: the stream's last batch, newer than the table's poll (how long it took is not kept)
    assert.equal(synced()?.by, "stream", JSON.stringify(st()));
    assert.ok(Math.abs(Date.parse(synced()!.at) - (Date.now() - 30 * 60_000)) < 60_000, synced()!.at);
    assert.equal(synced()!.seconds, null);
    const before = Date.now();
    await apply(batch({ 11: "new" }), 0x20n);
    assert.equal(synced()?.by, "stream");
    assert.ok(Date.parse(synced()!.at) >= before && synced()!.seconds !== null && synced()!.seconds! >= 0, JSON.stringify(synced()));
    assert.deepEqual(events.map((e) => [e.kind, e.table]), [["recovered", "public.t"]]);
    assert.match(events[0]!.message, /^current again \(it had failed: replication: the slot is in use\)$/);
    await apply(batch({ 12: "new" }), 0x30n);
    assert.equal(events.length, 1, "current again once, never at every batch");
  });
});

// A SYNC'S TIME IS ONE VALUE, THE LEDGER'S (`Sync.polledAt`, `Synced`): the ledger's now() beside the run's `new Date()`
// were two, until a read of the ledger replaced one with the other. Held offline where no source is needed: a swap and a
// stream batch, in a session zone that is not UTC (the time is an instant, whatever the zone it is read in), the value
// the run says equal to the ledger's before anything reads the ledger again, and to the millisecond across a restart.
// A poll's own is held against a real source: tests/integration/duck-poll.itest.ts "right after its copy and after each poll".
test("the time a swap and a stream batch say is the time the ledger holds, at once, in any session zone, and a restart reads the same", async () => {
  await aRun(async ({ store, sync, st, apply }) => {
    await store.writer.run("SET TimeZone = 'Asia/Kathmandu'");
    const s = sync as unknown as { swap: (t: AddedTable, side: string, o: { snapshot: string | null; behind: string | null }) => Promise<void>; readPolledAt: () => Promise<void>; readSynced: () => Promise<void> };
    const instant = async (sql: string): Promise<string> => new Date(Number((await store.writer.runAndReadAll(sql)).getRowsJS()[0]![0])).toISOString();
    const polled = (): Promise<string> => instant(`SELECT epoch_ms(polled_at) FROM ${MASON_SCHEMA}.poll_state WHERE source = 'public.t'`);
    const applied = (): Promise<string> => instant(`SELECT epoch_ms(applied_at) FROM ${MASON_SCHEMA}.stream_state`);
    const kept = (): string | null | undefined => (st().kept as { syncedAt?: string | null }).syncedAt;
    const synced = (): { at: string; by: string } => st().synced as { at: string; by: string };

    const before = Date.now();
    await store.writer.run("CREATE TABLE public.t__mason_copy AS SELECT * FROM public.t");
    await s.swap(T, "public.t__mason_copy", { snapshot: "200:200:", behind: null });
    const ledger = await polled();
    assert.equal(kept(), ledger, "the swap's time, as written, with nothing having read the ledger since");
    assert.ok(Date.parse(ledger) >= before && Date.parse(ledger) <= Date.now(), `an instant, not a wall clock of another zone: ${ledger}`);
    await s.readPolledAt();
    assert.equal(kept(), ledger, "a read of the ledger moves nothing");

    await apply(batch({ 11: "new" }), 0x20n);
    assert.deepEqual([synced().by, synced().at], ["stream", await applied()], "a batch's time, as written");
    const said = synced().at;
    await s.readSynced();
    assert.deepEqual([synced().by, synced().at], ["stream", said], "and what a start reads back");
  });
});

// `readPolledAt` ON THE WRITER'S CONNECTION BESIDE A COMMIT ON THE REBUILDS': its SELECT's snapshot may be older than a
// commit whose time is set while it is answered, and writing back what it read moved that time backwards. The SELECT's
// answer is held here until a real swap has committed and said its time, so the order is the test's, never the machine's.
test("a read of the ledger answered after a later commit leaves the later time, drops a removed table's, and keeps one a commit gave meanwhile", async () => {
  await aRun(async ({ store, sync, st }) => {
    const s = sync as unknown as { swap: (t: AddedTable, side: string, o: { snapshot: string | null; behind: string | null }) => Promise<void>; readPolledAt: () => Promise<void>; polledAt: Map<string, string> };
    const kept = (): string | null | undefined => (st().kept as { syncedAt?: string | null }).syncedAt;
    const swapped = async (): Promise<void> => {
      await store.writer.run("CREATE TABLE public.t__mason_copy AS SELECT * FROM public.t");
      await s.swap(T, "public.t__mason_copy", { snapshot: "200:200:", behind: null });
    };
    const noRow = (): Promise<unknown> => store.writer.run(`DELETE FROM ${MASON_SCHEMA}.poll_state WHERE source = 'public.t'`);
    /** a read of the ledger whose SELECT has answered and whose answer waits for `meanwhile` */
    const readBeside = async (meanwhile: () => Promise<void>): Promise<void> => {
      const w = store.writer as unknown as { runAndReadAll: (...a: unknown[]) => Promise<unknown> };
      const real = w.runAndReadAll;
      let answered!: (r: unknown) => void;
      const held = new Promise<unknown>((resolve) => { answered = resolve; });
      w.runAndReadAll = (...a: unknown[]) => {
        w.runAndReadAll = real;
        void real.apply(store.writer, a).then(answered);
        return held.then(async (r) => { await done; return r; });
      };
      let finished!: () => void;
      const done = new Promise<void>((resolve) => { finished = resolve; });
      const read = s.readPolledAt();
      await held;
      await meanwhile();
      finished();
      await read;
    };
    const older = kept();
    assert.ok(typeof older === "string", String(older));
    // the SELECT holds the older time (seeded an hour ago); the commit's is newer: it stands
    let newer = "";
    await readBeside(async () => { await swapped(); newer = kept()!; });
    assert.ok(newer > older!, `${older} to ${newer}`);
    assert.equal(kept(), newer, "a read answered after a later commit moves nothing back");
    // a table the ledger no longer holds (removed): gone from what the run says, as the clear did
    await noRow();
    await s.readPolledAt();
    assert.equal(s.polledAt.has("public.t"), false, "a removed table's time is dropped");
    // no row at the SELECT, and a commit gives it one while it is answered: kept
    await readBeside(swapped);
    assert.equal(s.polledAt.has("public.t"), true, "a time a commit gave meanwhile is kept");
    assert.equal(kept(), s.polledAt.get("public.t"));
    // and a time the ledger holds and the run does not is read in
    const was = s.polledAt.get("public.t")!;
    s.polledAt.delete("public.t");
    await s.readPolledAt();
    assert.equal(s.polledAt.get("public.t"), was, "a start reads every table's");
  });
});

test("the changes a catch-up held, replayed after its poll, are written but are no position of the stream: no table's last sync, no stream_state", async () => {
  await aRun(async ({ store, sync, st, rows }) => {
    const s = sync as unknown as {
      behind: Map<string, { why: string }>; held: Map<string, TableChanges>; rebuilderLane: unknown; streamFailures: number;
      poll: (lane: unknown, tables: readonly AddedTable[]) => Promise<unknown[]>; catchUp: (t: AddedTable) => Promise<unknown>;
      writersOverNow: (t: AddedTable, mark: { why: string }) => Promise<boolean>;
    };
    const applied = async (): Promise<number> => Number((await store.writer.runAndReadAll(`SELECT epoch_ms(applied_at) FROM ${MASON_SCHEMA}.stream_state`)).getRowsJS()[0]![0]);
    const before = { synced: JSON.stringify(st().synced), applied: await applied() };
    // public.t is behind (a copy just swapped in), its catch-up poll found nothing new (the source is never reached),
    // and the stream held two changes of it meanwhile
    s.behind.set("public.t", { why: "after its copy" });
    s.held.set("public.t", batch({ 11: "held", 1: null }).get("public.t")!);
    s.rebuilderLane = { conn: store.writer, inFlight: false };
    s.poll = async () => [{ source: "public.t" }];
    // no transaction writes it on the database (issue 1212's read, which reaches the source)
    s.writersOverNow = async () => true;
    s.streamFailures = 3;
    await s.catchUp(T);
    assert.deepEqual(await rows(), [10, 10, 10], "the held changes are written, and counted");
    assert.equal(await one(store, "SELECT v FROM public.t WHERE id = 11"), "held");
    assert.equal(await applied(), before.applied, "stream_state.applied_at is the batches' that held them, never the replay's");
    assert.equal(JSON.stringify(st().synced), before.synced, "the replay is not the stream's last sync of the table");
    assert.equal(s.streamFailures, 3, "a replay is not the stream working again");
  });
});

async function one(store: DuckStore, sql: string): Promise<unknown> { return (await store.writer.runAndReadAll(sql)).getRowsJS()[0]![0]; }

test("a whole-sync failure over is said, once, as a recovered of no table: the publication and slot ready, the database attached, the stream applying", async () => {
  await aRun(async ({ sync, events, apply }) => {
    const s = sync as unknown as Record<string, unknown> & { pass: () => Promise<void> };
    let prepare: Error | null = new Error("the slot could not be read: connection refused");
    let attach: Error | null = null;
    s.prepareReplication = async () => { if (prepare !== null) throw prepare; };
    s.attach = async () => { if (attach !== null) throw attach; };
    s.work = async () => undefined;
    s.detach = async () => undefined;
    s.startStream = () => undefined;
    const kinds = (): string[] => events.filter((e) => e.table === null).map((e) => `${e.kind}: ${e.message}`);
    await assert.rejects(s.pass());
    prepare = null;
    await s.pass();
    await s.pass();
    attach = new Error("connection refused");
    await assert.rejects(s.pass());
    attach = null;
    await s.pass();
    await s.pass();
    // the failure with its way out, as the replicated table's own line says it (src/duck/sync.ts pass)
    const failed = "replication: the slot could not be read: connection refused — public.t is NOT kept current until it is fixed: " +
      "give its entry sync: poll <interval> (poll 5m) in the sources file to poll it instead";
    assert.deepEqual(kinds(), [
      `stream_failed: ${failed}`,
      `recovered: the publication and the slot are ready again (it had failed: ${failed})`,
      "source_unreachable: could not attach the database: connection refused",
      "recovered: the database is attached again (it had failed: connection refused)",
    ], "each over once, at the pass that did what had failed");
    // the stream stopped (its own failure: startStream's, which needs a source): over at the next batch it applies
    (s.wholeFailure as { stream: string | null }).stream = "replication: the source closed the connection";
    await apply(batch({ 11: "new" }), 0x20n);
    await apply(batch({ 12: "new" }), 0x30n);
    assert.deepEqual(kinds().slice(4), ["recovered: the stream applies changes again (it had failed: replication: the source closed the connection)"]);
  });
});

test("a table the named publication does not carry is never credited with the stream's last time: its last sync is its poll's", async () => {
  await aRun(async ({ sync, st }) => {
    const s = sync as unknown as { unpublished: Map<string, string>; readSynced: (only?: ReadonlySet<string>) => Promise<void> };
    assert.equal((st().synced as { by: string }).by, "stream", "streamed: the stream's last batch, newer than its poll");
    // the pass found the publication does not carry it: read again, that table alone
    s.unpublished.set("public.t", "publication mason_x does not carry public.t");
    await s.readSynced(new Set(["public.t"]));
    const synced = st().synced as { at: string; by: string };
    assert.equal(synced.by, "poll", JSON.stringify(synced));
    assert.ok(Math.abs(Date.parse(synced.at) - (Date.now() - 60 * 60_000)) < 60_000, synced.at);
  });
});

test("the slot's WAL is read with the database's position, at most every 30 s, and a read that failed is its error, never a 0", async () => {
  // imported when the test runs: at a commit without them this file still loads, and the test fails by name
  const m = await import("../src/duck/sync.ts") as unknown as { slotWalOf?: (s: unknown, name: string, at: number) => unknown; SLOT_READ_MS?: number };
  assert.equal(typeof m.slotWalOf, "function", "src/duck/sync.ts slotWalOf");
  const at = Date.parse("2026-10-28T09:00:00.000Z");
  const row = { exists: true, active: true, activePid: "7", plugin: "pgoutput", database: "x", confirmedFlush: "0/10", walStatus: "reserved", retainedBytes: 123_456n, safeBytes: 4_096n };
  assert.deepEqual(m.slotWalOf!(row, "mason_x", at), { walHeldBytes: 123_456, walStatus: "reserved", safeWalSizeBytes: 4_096, at: "2026-10-28T09:00:00.000Z" });
  assert.deepEqual(m.slotWalOf!({ ...row, safeBytes: null }, "mason_x", at), { walHeldBytes: 123_456, walStatus: "reserved", safeWalSizeBytes: null, at: "2026-10-28T09:00:00.000Z" },
    "no cap: max_slot_wal_keep_size unset");
  assert.deepEqual(m.slotWalOf!({ ...row, walStatus: "lost", retainedBytes: null, safeBytes: null }, "mason_x", at), { walHeldBytes: 0, walStatus: "lost", safeWalSizeBytes: null, at: "2026-10-28T09:00:00.000Z" },
    "a lost slot's WAL was freed: it holds none");
  assert.match(String((m.slotWalOf!({ ...row, retainedBytes: null }, "mason_x", at) as { error?: string }).error), /no restart position yet/, "unknown is said, never a 0");
  assert.match(String((m.slotWalOf!({ ...row, exists: false }, "mason_x", at) as { error?: string }).error), /^replication slot mason_x does not exist on the database/);
  await aRun(async ({ sync }) => {
    const s = sync as unknown as { slotWal: { wal: unknown; at: number } | null };
    const status = async (): Promise<unknown> => (await sync.streamStatus())!.slotWal;
    // the source is not there: the position and the slot are each said as their error
    assert.match(String((await status() as { error: string }).error), /^the database could not be reached: /);
    // read 10 s ago: not again (the position is read again, at most every 5 s; the slot is not due)
    const recent = { wal: { walHeldBytes: 1, walStatus: "reserved", safeWalSizeBytes: null, at: new Date(Date.now() - 10_000).toISOString() }, at: Date.now() - 10_000 };
    s.slotWal = recent;
    (sync as unknown as { dbPosition: unknown }).dbPosition = null;
    assert.deepEqual(await status(), recent.wal, "within SLOT_READ_MS the slot is not read again");
    s.slotWal = { ...recent, at: Date.now() - m.SLOT_READ_MS! - 1 };
    (sync as unknown as { dbPosition: unknown }).dbPosition = null;
    assert.match(String((await status() as { error: string }).error), /^the database could not be reached: /, "past it, read again");
  });
});

test("streamStatus({ refresh: false }) never reaches the database: the position and the slot as last read, or not read yet (GET /metrics' read; a scrape costs the source nothing)", async () => {
  await aRun(async ({ sync }) => {
    const s = sync as unknown as { pgOptions: () => unknown; dbPosition: unknown; slotWal: unknown };
    // every connection the status opens is made with the sync's options: counted here, and refused (no database here)
    let connects = 0;
    const options = s.pgOptions.bind(sync);
    s.pgOptions = () => { connects++; return options(); };
    s.dbPosition = null;
    s.slotWal = null;
    const cold = await (sync.streamStatus as (o?: { refresh?: boolean }) => ReturnType<typeof sync.streamStatus>)({ refresh: false });
    assert.equal(connects, 0, "nothing read yet, and still no connection");
    assert.match(String((cold!.database as { error: string }).error), /^not read yet/);
    assert.equal(cold!.lag.bytes, null, "no position: the lag in bytes is unknown, never a 0");
    // as last read: the cached position and slot, with when they were read, however old — and no connection
    const at = Date.now() - 600_000;
    s.dbPosition = { lsn: 0x500n, at };
    const wal = { walHeldBytes: 4_096, walStatus: "reserved", safeWalSizeBytes: null, at: new Date(at).toISOString() };
    s.slotWal = { wal, at };
    for (let i = 0; i < 5; i++) {
      const cached = await (sync.streamStatus as (o?: { refresh?: boolean }) => ReturnType<typeof sync.streamStatus>)({ refresh: false });
      assert.deepEqual([cached!.database, cached!.slotWal], [{ lsn: "0/500", at: new Date(at).toISOString() }, wal]);
    }
    assert.equal(connects, 0, "five scrapes of a stale position: no connection");
    // the default (the sampler, mason status) reads it again: one connection
    await sync.streamStatus();
    assert.equal(connects, 1, "the refreshing read connects");
  });
});

test("the disk under the copy: free where its file is, by the sync's own measure, and what the first syncs running are projected to add, as their chunks' check computed it", async () => {
  await aRun(async ({ store, sync }) => {
    const s = sync as unknown as { diskStatus?: () => unknown; diskFree: (dir: string) => number; copyLive: Map<string, Record<string, unknown>>;
      diskShort: (t: AddedTable, p: unknown, disk: unknown, live: Record<string, unknown>) => string | null };
    assert.equal(typeof s.diskStatus, "function", "src/duck/sync.ts Sync.diskStatus");
    const dir = path.dirname(store.file);
    s.diskFree = () => 80 * 2 ** 30;
    assert.deepEqual(s.diskStatus!(), { path: dir, freeBytes: 80 * 2 ** 30, projectedBytes: null }, "no copy running: nothing projected");
    // a copy whose chunks' check projected what its pages left add (copyDiskProjection): kept on its live state, said
    const live: Record<string, unknown> = { diskNeeded: null };
    s.copyLive.set("public.t", live);
    const short = s.diskShort(T, { pages: 100, done: [{ first: 0, end: 50 }] }, { bytesAtStart: 0, doneAtStart: [] }, live);
    assert.equal(short, null, "80 GiB free: the copy goes on");
    assert.ok(typeof live.diskNeeded === "number" && live.diskNeeded > 0, `what its 50 pages left would add: ${live.diskNeeded}`);
    s.copyLive.set("public.u", { diskNeeded: 1_000 });
    s.copyLive.set("public.v", { diskNeeded: null });
    assert.equal((s.diskStatus!() as { projectedBytes: number }).projectedBytes, Math.round((live.diskNeeded as number) + 1_000), "summed over the copies that can say");
    // a free space that cannot be read is its error, never a 0
    s.diskFree = () => { throw new Error("ENOENT: no such file or directory"); };
    const failed = s.diskStatus!() as { freeBytes: unknown; error?: string };
    assert.equal(failed.freeBytes, null);
    assert.match(String(failed.error), /^the free space where the synced data is could not be read: ENOENT/);
    s.copyLive.clear();
  });
});

test("a stream's failure is over when the stream next applies a batch WITH A POSITION — never at a pass's publication check, nor at a piece of a large transaction", async () => {
  await aRun(async ({ sync, events, st }) => {
    const s = sync as unknown as { settlePrepared?: (t: readonly AddedTable[]) => Promise<void>; wholeFailure: { stream: string | null };
      applyStreamed: (b: Map<string, TableChanges>, lsn: bigint | null, at: Date) => Promise<void> };
    assert.equal(typeof s.settlePrepared, "function", "src/duck/sync.ts Sync.settlePrepared: what a pass's publication check settles");
    // the stream failed (its error on the table it kept current, as startStream's failure records it)
    s.wholeFailure.stream = "replication: the slot is in use";
    const said = (): string[] => events.map((e) => `${e.kind} ${e.table ?? "-"}: ${e.message}`);
    // a pass: the publication and slot are as they should be — that says nothing of the copy
    await s.settlePrepared!([T]);
    assert.equal(st().error, "replication: the slot is in use", "the publication check does not clear the stream's failure");
    assert.deepEqual(said(), [], "and says no recovery");
    // a piece of a large transaction: written, but no position yet
    await s.applyStreamed(decoded(sync, batch({ 11: "piece" })), null, new Date());
    assert.equal(st().error, "replication: the slot is in use", "a piece without a position does not");
    assert.deepEqual(said(), []);
    // a batch with a position, of another table only (the database committed): every streamed table is current as of it
    const other: Map<string, TableChanges> = new Map([["public.other", batch({ 1: "x" }).get("public.t")!]]);
    await s.applyStreamed(other, 0x40n, new Date());
    assert.equal(st().error, null, "current as of the batch's position");
    assert.deepEqual(said(), [
      "recovered -: the stream applies changes again (it had failed: replication: the slot is in use)",
      "recovered public.t: current again (it had failed: replication: the slot is in use)",
    ]);
  });
});

/** a copy's state as the run's /api/state row reads it (src/cli/run-server.ts runState's own derivations), and what mason
 *  wait and mason status make of it (src/cli/readiness.ts) */
async function asRead(st: () => Record<string, unknown>): Promise<{ sync: Record<string, unknown>; error: unknown; readiness: { ready: boolean; failed: string[] }; word: string }> {
  const r = await import("../src/cli/readiness.ts") as unknown as { tableSync: (c: unknown, now: number) => Record<string, unknown>;
    readiness: (s: unknown) => { ready: boolean; failed: string[] }; readinessWord: (r: unknown) => string };
  const c = st();
  const row = { table: c.source, added: true, rows: c.rows, error: c.error ?? null, kept: c.kept, sync: r.tableSync(c, Date.now()),
    copy: c.phase === "copied" ? { phase: "done", rowsCopied: c.rows, updatedAt: "" } : c.phase === "failed" ? { phase: "failed", rowsCopied: 0, updatedAt: "" } : null };
  const readiness = r.readiness({ tables: [row] });
  return { sync: row.sync, error: row.error, readiness, word: r.readinessWord(readiness) };
}

test("a copied table's failed catch-up is its failure until it is caught up: said on its row, and mason wait fails (issue 82's shape)", async () => {
  await aRun(async ({ sync, st }) => {
    const s = sync as unknown as { behind: Map<string, { why: string }>; retries: Map<string, { failures: number; at: number }>; states: Map<string, Record<string, unknown>> };
    const m = "its catch-up poll failed (the synced data serves as it was; …): Parser Error: VALUES lists must all be the same length";
    s.behind.set("public.t", { why: "after its whole read" });
    s.retries.set("public.t", { failures: 1, at: Date.now() + 5 * 60_000 });
    s.states.set("public.t", { ...s.states.get("public.t")!, phase: "copied", error: m });
    assert.equal(st().phase, "copied");
    assert.match(String((st().kept as { why: string }).why), /its last catch-up failed, tried again after \d\d:\d\d UTC$/);
    const read = await asRead(st);
    assert.deepEqual([read.sync.state, read.error, read.readiness.ready, read.word], ["failed", m, false, "Failed"]);
    // queued after a copy that went well (no error): catching up, and not ready until it ends (issue 834)
    s.states.set("public.t", { ...s.states.get("public.t")!, error: null });
    const queued = await asRead(st);
    assert.deepEqual([queued.sync.state, queued.readiness.ready], ["catching-up", false]);
  });
});

test("an idle stream that has everything the database wrote clears a copied table's stream error, as a batch with a position does", async () => {
  await aRun(async ({ sync, st, events }) => {
    const s = sync as unknown as { streamCurrent: () => void; onWriter: <T>(f: () => Promise<T>) => Promise<T>; joinedNow: Set<string> };
    s.joinedNow = new Set(["public.t"]);
    assert.equal(st().error, "replication: the slot is in use", "a stream error from the run before, on a copied table");
    assert.equal((await asRead(st)).readiness.ready, false);
    s.streamCurrent();
    await s.onWriter(async () => undefined);
    assert.equal(st().error, null, "the keepalive says the stream has everything: the error is over");
    assert.ok(events.some((e) => e.kind === "recovered" && e.table === "public.t"), "and said, as recovered");
    assert.equal((await asRead(st)).readiness.ready, true);
  });
});

test("a named publication's gap is its own error and its own recovery: set by the pass that finds it, cleared by the pass that finds the table carried again", async () => {
  await aRun(async ({ sync, events, st }) => {
    const s = sync as unknown as { settlePrepared: (t: readonly AddedTable[]) => Promise<void>; unpublished: Map<string, string>; wholeFailure: { prepare: string | null };
      states: Map<string, Record<string, unknown>> };
    // the table's last error was the stream's (from the run before): not the pass's to clear
    await s.settlePrepared([T]);
    assert.equal(st().error, "replication: the slot is in use");
    s.unpublished.set("public.t", "publication app_pub does not carry public.t: ALTER PUBLICATION app_pub ADD TABLE public.t");
    await s.settlePrepared([T]);
    assert.equal(st().error, "replication: publication app_pub does not carry public.t: ALTER PUBLICATION app_pub ADD TABLE public.t");
    assert.deepEqual(events.map((e) => e.kind), ["stream_failed"]);
    // issue 100: read as mason status and mason wait read it — left out, failed on its own row, and not ready
    assert.equal((st().kept as { state: string }).state, "left-out");
    const left = await asRead(st);
    assert.deepEqual([left.sync.state, left.error, left.readiness.ready, left.word], ["failed", st().error, false, "Failed"]);
    assert.deepEqual(left.readiness.failed, ["public.t: replication: publication app_pub does not carry public.t: ALTER PUBLICATION app_pub ADD TABLE public.t"]);
    assert.match(String((st().kept as { why: string }).why), /ADD TABLE public\.t — or give its entry sync: poll <interval> in the sources file/);
    s.unpublished.clear();
    await s.settlePrepared([T]);
    assert.equal(st().error, null, "carried again: its gap's error cleared by the pass that found it");
    const back = await asRead(st);
    assert.ok(["synced", "behind"].includes(String(back.sync.state)), String(back.sync.state));
    assert.equal(back.readiness.ready, true, "ready again");
    assert.deepEqual(events.map((e) => `${e.kind} ${e.table}`), ["stream_failed public.t", "recovered public.t"]);
    // a failure to prepare: a table never copied has it cleared by the pass that prepares (its copy is next); a copied
    // one keeps it until the stream applies a batch with a position
    s.wholeFailure.prepare = "replication: the slot could not be read: connection refused";
    s.states.set("public.t", { ...s.states.get("public.t")!, phase: "failed", error: s.wholeFailure.prepare });
    await s.settlePrepared([T]);
    assert.equal(st().error, null, "never copied: cleared");
    s.states.set("public.t", { ...s.states.get("public.t")!, phase: "copied", error: s.wholeFailure.prepare });
    await s.settlePrepared([T]);
    assert.equal(st().error, s.wholeFailure.prepare, "copied: current only once the stream says so");
  });
});

// A TABLE WHOSE NAME IS NO TABLE ON THE DATABASE NOW (issue 1199): renamed, moved to another schema or dropped. Only then:
// a table at its name, its own or another made or renamed into its place, is the sources file's
test("a table's name is no table only when the catalog has none of that name, and the log says where its oid is", async () => {
  const sync = await import("../src/duck/sync.ts");
  const shape = await import("../src/cdc/shape.ts");
  type Place = { schema: string; table: string };
  const nameGone = (sync as { nameGone?: (oid: number | undefined, shape: string | null | undefined) => boolean }).nameGone;
  const goneWords = (sync as { goneWords?: (t: { schema: string }, at: Place | null) => string }).goneWords;
  const placeOf = (shape as { placeOf?: (text: string | null) => Place | null }).placeOf;
  assert.equal(typeof nameGone, "function", "the sync tells a table whose name is no table");
  assert.ok(goneWords !== undefined && placeOf !== undefined);
  // renamed or dropped: its name is no table
  assert.equal(nameGone!(16401, null), true);
  // at its name: its own table, or another made or renamed into its place (read again whole by its shape)
  assert.equal(nameGone!(16401, "16401:[]"), false);
  assert.equal(nameGone!(16401, "16999:[]"), false);
  // a table whose oid the run never read (a test's), or a shape not read
  assert.equal(nameGone!(undefined, null), false);
  assert.equal(nameGone!(16401, undefined), false);
  // placeSql's answer read back
  assert.deepEqual(placeOf!('["archive", "events"]'), { schema: "archive", table: "events" });
  assert.equal(placeOf!(null), null);
  assert.equal(placeOf!("not json"), null);
  assert.equal(goneWords!({ schema: "public" }, { schema: "public", table: "activity" }), "it was renamed on the database, and is public.activity now");
  assert.equal(goneWords!({ schema: "public" }, { schema: "archive", table: "events" }), "it was moved to another schema on the database, and is archive.events now");
  assert.equal(goneWords!({ schema: "public" }, null), "no table of that name is on the database now, and the table it was is gone (dropped)");
});

// WHAT A LOOK AT A REPLICATED TABLE'S NAME DECIDES BY (issue 1208): its name no table, another table at its name (dropped
// and made again, or renamed into its place: read again whole), or its own table
test("a look at a replicated table's name tells a name gone from another table at it, and its own table from both", async () => {
  const sync = await import("../src/duck/sync.ts");
  const placeVerdict = (sync as { placeVerdict?: (oid: number | undefined, p: { shape: string | null } | undefined) => string | null }).placeVerdict;
  assert.equal(typeof placeVerdict, "function", "the sync tells what a look found");
  assert.equal(placeVerdict!(16401, { shape: null }), "gone");
  assert.equal(placeVerdict!(16401, { shape: "16999:[]" }), "other");
  assert.equal(placeVerdict!(16401, { shape: "16401:[[\"id\",23,-1,1,false]]" }), null);
  // a table whose oid the run never read (a test's), a name not looked at, and a shape without an oid
  assert.equal(placeVerdict!(undefined, { shape: null }), null);
  assert.equal(placeVerdict!(16401, undefined), null);
  assert.equal(placeVerdict!(16401, { shape: "[]" }), null);
});
