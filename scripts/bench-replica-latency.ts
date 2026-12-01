#!/usr/bin/env node
/**
 * HOW FAR BEHIND POSTGRES THE SYNCED DATA IS (issue 1207; docs/BENCHMARK.md "The latency mode"; the results in
 * docs/MEASUREMENTS.md "How far behind Postgres"). Four parts, each against a baseline over the same data:
 *
 *   lag         a steady write load (transactions a second × rows each) into a table under `sync: replication`, and
 *               for each transaction the time from its COMMIT returning on Postgres until a query through Mason's
 *               Postgres API sees it: p50, p95, p99 and the most. Runs change one thing each: the rate, the rows a
 *               transaction, queries running beside it, the streamed table's size.
 *   backlog     the same load while Mason is stopped for each of --stops minutes: from the restart, how long until
 *               Mason answers, until every change made while it was down is visible, and until the lag is back to
 *               the steady one.
 *   first-sync  the same load while a large table's first sync runs beside the stream (`mason add <t> --sync
 *               replication`): the lag before, during and after it.
 *   poll        one table of each of --sizes under `sync: poll <--poll-interval>` and a write a second: the time
 *               between polls on the source (the interval after Mason's four-times stretch), each poll's statements'
 *               time on the source (from its log), Mason's own time per poll, and the lag.
 *
 *   node scripts/bench-replica.ts --latency --pg-data /var/lib/postgresql/bench-latency --label "<the machine>" \
 *     --disk "<the disk>" --out /tmp/bench-latency.json
 *     --pg-bin <dir>          Postgres's programs (default /usr/lib/postgresql/18/bin)
 *     --pg-data <dir>         the throwaway cluster's folder, made here and removed at the end (run as root, a folder
 *                             the postgres user can reach: /var/lib/postgresql/<name>)
 *     --work <dir>            Mason's projects and synced data, one folder a part (default the OS temp dir)
 *     --memory 8GiB           Postgres gets a read replica's settings for this much (shared_buffers a quarter), and
 *                             Mason's engine half of it (MASON_DUCKDB_MEMORY), as the cold mode's containers do
 *     --parts lag,backlog,first-sync,poll   (default all four)
 *     --lag-runs <name,…>     only these of the lag part's runs (--help lists them below)
 *     --seconds 120           each lag run's measured time, after --warmup 10 (a run under 1 transaction a second
 *                             measures long enough for 60 commits)
 *     --stops 1,10,60         the backlog part's stops, in minutes
 *     --sizes 1M,10M,100M     the polled tables; --big-rows 10M the streamed big table (a run of the lag part, and the
 *                             table the queries beside read); the first-sync part syncs the largest size that fits
 *     --poll-interval 5s      the polled tables' sync: poll <interval>; --polls 6 polls measured per size at least
 *     --query-clients 4       the clients running queries beside the load in the lag part's "queries" run
 *     --reserve-gb 10         a table whose estimate would leave less free disk than this is skipped, and said
 *     --quiet-load 1.0        before each measured run, wait (at most --quiet-wait 30 minutes) until the load average
 *                             is under this, no other test run is on the machine and no other Postgres is running a
 *                             statement; recorded either way
 *     --probe-ms 50           the probe queries Mason at most once in this many ms (0: back to back)
 *     --label, --disk         the machine and its disk, in words, written into the result
 *
 * THE LAG RUNS (each names the run it changes one thing of):
 *   rate-0.05, rate-0.2, rate-1, rate-10, rate-100, rate-1000   1-row transactions at that many a second (one every
 *                                                    20 s measures 20 commits; the slow rates show what a lone commit
 *                                                    waits for)
 *   rows-100, rows-1000                              10 transactions a second of that many rows (against rate-10)
 *   queries                                          rate-100 with --query-clients running queries through Mason
 *   big-table                                        rate-100 into a streamed table of --big-rows rows
 *
 * HOW A CHANGE IS SEEN: each transaction inserts its rows with its own number in `tx`. One process writes (its
 * connections to Postgres) and probes (one connection to Mason, querying `SELECT tx, count(*) … WHERE tx >= <the first
 * number not seen yet> GROUP BY tx`), so the commit and the sight are read on one clock. A transaction is seen when all
 * its rows are; one seen in part first is counted (`partial`). The probe runs at most once every --probe-ms, to keep
 * its own load on Mason light: back to back it sent about 100 queries a second, and a dry run measured the same lag
 * either way. So a lag includes up to one probe's interval and round trip, which the result records. Writes are
 * scheduled at a fixed rate (open loop) on several connections, so a slow commit does not slow the rate; a start later
 * than its schedule is recorded. A lag run's writer goes on 5 s past its window, so the window's last commits are
 * applied as a steady load's are.
 *
 * WHAT IT RUNS: its own Postgres cluster from --pg-bin, with wal_level=logical, a replica's settings for --memory and
 * every statement of Mason's role logged with its duration; synthetic tables only; and Mason as `mason serve` from this
 * checkout, one project a part, on loopback. The writer is the database's superuser; Mason's role owns the tables (so
 * Mason makes its own publication) and has REPLICATION. At the end every Mason is stopped, its slot and publication
 * dropped, the cluster stopped and its folder removed, and Mason's folders removed (its log kept in <--out>.logs/, without
 * its line per statement; every commit's times in <--out>.raw/). A signal (Ctrl-C, which reaches the load process and
 * Mason too) or a load process that ends early ends every wait of the run (`ABORT`) and cleans up the same way: exit
 * 130 or 143 for a signal, 1 with the error otherwise. A failed start removes the cluster it made. The result is
 * written after each part.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fork, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { Usage, commit, freePort, parseCount, percentile, replicaSettings, round } from "./bench-replica.ts";

const SCRIPT = fileURLToPath(import.meta.url);
const REPO = path.resolve(path.dirname(SCRIPT), "..");
const MAIN = path.join(REPO, "src/cli/main.ts");
const DATABASE = "bench_latency";
const MASON_ROLE = "mason_bench";
/** the bytes a row of `tableSql`'s shape takes on the source (its heap and primary key) and in Mason's synced data,
 *  for the disk check, with headroom: the published run measured 109 and 8 (tests/fixtures/bench-latency.json), and
 *  the check adds a quarter for what a load writes beside */
const SOURCE_BYTES_PER_ROW = 130;
const MASON_BYTES_PER_ROW = 30;
/** the lag of the commits before this share of a backlog's threshold is "caught up" (`caughtUp`) */
const CATCH_UP_FLOOR_MS = 1000;
/** how long a backlog's restart may take to catch up before the part says it did not */
const CATCH_UP_LIMIT_MS = 30 * 60_000;

const now = (): number => performance.timeOrigin + performance.now();
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/**
 * THE RUN'S END, EARLY: a signal (Ctrl-C reaches every process of the group: the load process and Mason too), or a
 * load process that ended before its result. Every wait of the run's own flow is a `pause`, which this ends at once, so
 * nothing starts again beside the cleanup (a backlog part waiting to start Mason again).
 */
const ABORT = new AbortController();
/** a wait of the run's flow: ends early, rejecting with the run's end, once the run is ending */
const pause = async (ms: number): Promise<void> => { await delay(Math.max(0, ms), undefined, { signal: ABORT.signal }); };
/** the run is ending: its first reason is kept */
function endRun(reason: Error): void { if (!ABORT.signal.aborted) ABORT.abort(reason); }
/** a signal's end of the run, told apart from a failure where the run's error is reported */
export class Interrupted extends Error {}

// --------------------------------------------------------------------------------------------- the runs

/** a lag run: its load, the table it writes, whether queries run beside it, the run it changes one thing of, and the
 *  commits it measures at least (`MIN_COMMITS` unless it says) */
export interface LagRun { name: string; rate: number; rowsPerTx: number; table: "events" | "big"; queries: boolean; against: string | null; change: string; minCommits?: number }
export const LAG_RUNS: LagRun[] = [
  { name: "rate-0.05", rate: 0.05, rowsPerTx: 1, table: "events", queries: false, against: "rate-100", change: "1 transaction every 20 s", minCommits: 20 },
  { name: "rate-0.2", rate: 0.2, rowsPerTx: 1, table: "events", queries: false, against: "rate-100", change: "1 transaction every 5 s" },
  { name: "rate-1", rate: 1, rowsPerTx: 1, table: "events", queries: false, against: "rate-100", change: "1 transaction a second" },
  { name: "rate-10", rate: 10, rowsPerTx: 1, table: "events", queries: false, against: "rate-100", change: "10 transactions a second" },
  { name: "rate-100", rate: 100, rowsPerTx: 1, table: "events", queries: false, against: null, change: "100 transactions a second (the baseline)" },
  { name: "rate-1000", rate: 1000, rowsPerTx: 1, table: "events", queries: false, against: "rate-100", change: "1,000 transactions a second" },
  { name: "rows-100", rate: 10, rowsPerTx: 100, table: "events", queries: false, against: "rate-10", change: "100 rows a transaction" },
  { name: "rows-1000", rate: 10, rowsPerTx: 1000, table: "events", queries: false, against: "rate-10", change: "1,000 rows a transaction" },
  { name: "queries", rate: 100, rowsPerTx: 1, table: "events", queries: true, against: "rate-100", change: "queries running beside it" },
  { name: "big-table", rate: 100, rowsPerTx: 1, table: "big", queries: false, against: "rate-100", change: "the streamed table holds --big-rows rows" },
];
/** the backlog and first-sync parts' load: the lag part's baseline */
const STEADY = { rate: 100, rowsPerTx: 1 };
/** at least this many commits in a lag run: a slow rate runs longer */
const MIN_COMMITS = 60;
export const runSeconds = (seconds: number, warmup: number, rate: number, minCommits = MIN_COMMITS): number => Math.max(seconds, minCommits / rate) + warmup;
/** the writer goes on this long after a lag run's window: the stream applies a batch at a commit once 500 ms have
 *  passed since its first change, else at its next keepalive, so the window's last commits are applied as a steady
 *  load's are, never left to wait for a keepalive (what the slowest rates measure) */
const TAIL_SECONDS = 5;
/** how long the probe goes on after the writer stops, until every commit is seen: a run Mason falls behind in is
 *  measured to its last commit, never cut short */
const DRAIN_MS = 15 * 60_000;

/** what the "queries" run sends through Mason, over the big table, back to back on each client */
export const BESIDE_QUERIES = (t: string): string[] => [
  `SELECT status, count(*), sum(amount) FROM public.${t} GROUP BY status ORDER BY status`,
  `SELECT date_trunc('day', created_at) AS day, count(*) FROM public.${t} WHERE tenant = 42 GROUP BY 1 ORDER BY 1`,
  `SELECT tenant, sum(amount) AS total FROM public.${t} GROUP BY tenant ORDER BY total DESC, tenant LIMIT 20`,
];

export const tableName = (rows: number): string => rows >= 1e6 && rows % 1e6 === 0 ? `t_${rows / 1e6}m` : rows >= 1e3 && rows % 1e3 === 0 ? `t_${rows / 1e3}k` : `t_${rows}`;

/** a synthetic table of `rows` rows: an orders-like row of about 90 bytes, its key from a sequence past them, `tx` 0
 *  for every row made here (a write's rows carry their transaction's number) */
export function tableSql(name: string, rows: number): string[] {
  return [
    `CREATE SEQUENCE public.${name}_id START ${rows + 1}`,
    `CREATE TABLE public.${name} (id bigint PRIMARY KEY DEFAULT nextval('public.${name}_id'), tx bigint NOT NULL, tenant integer NOT NULL, ` +
      `status text NOT NULL, amount numeric(12,2) NOT NULL, created_at timestamptz NOT NULL, note text)`,
    ...(rows > 0 ? [`INSERT INTO public.${name} (id, tx, tenant, status, amount, created_at, note) SELECT g, 0, 1 + g % 200, ` +
      `(ARRAY['pending','paid','shipped','delivered','cancelled','refunded'])[1 + g % 6], round((5 + (g % 49500) / 100.0)::numeric, 2), ` +
      `timestamptz '2025-01-01 00:00:00+00' + g * interval '1 second', CASE WHEN g % 3 = 0 THEN NULL ELSE 'note ' || g END FROM generate_series(1, ${rows}) g`] : []),
    `ALTER TABLE public.${name} OWNER TO ${MASON_ROLE}`,
    `ALTER SEQUENCE public.${name}_id OWNER TO ${MASON_ROLE}`,
    `VACUUM (ANALYZE) public.${name}`,
  ];
}

/** one transaction's insert: `$1` its number, `$2` its rows */
export const INSERT_SQL = (t: string): string =>
  `INSERT INTO public.${t} (tx, tenant, status, amount, created_at, note) SELECT $1, 1 + (g % 200), ` +
  `(ARRAY['pending','paid','shipped','delivered','cancelled','refunded'])[1 + g % 6], 9.99 + g % 100, now(), 'written by the bench' FROM generate_series(1, $2::int) g`;

// --------------------------------------------------------------------------------------------- the options

export interface LatencyOptions {
  pgBin: string; pgData: string; work: string; memoryBytes: number; parts: Set<string>; lagRuns: string[]; seconds: number; warmup: number;
  stops: number[]; sizes: number[]; bigRows: number; pollSeconds: number; polls: number; queryClients: number; reserveGb: number;
  quietLoad: number; quietWaitMinutes: number; label: string; disk: string; out: string; probeMs: number;
}
const PARTS = ["lag", "backlog", "first-sync", "poll"];

export function parseMemory(s: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(GiB|GB|MiB|MB)$/i.exec(s.trim());
  if (m === null) throw new Usage(`--memory ${JSON.stringify(s)}: write 8GiB or 512MiB`);
  return Math.round(Number(m[1]) * (m[2]!.toLowerCase().startsWith("g") ? 2 ** 30 : 2 ** 20));
}
export function parseInterval(s: string): number {
  const m = /^(\d+)(s|m)$/.exec(s.trim());
  if (m === null) throw new Usage(`--poll-interval ${JSON.stringify(s)}: write 5s or 1m`);
  return Number(m[1]) * (m[2] === "m" ? 60 : 1);
}

export function parseLatencyArgs(argv: string[]): LatencyOptions {
  const o: LatencyOptions = {
    pgBin: "/usr/lib/postgresql/18/bin", pgData: path.join(os.tmpdir(), `bench-latency-pg-${process.pid}`), work: os.tmpdir(), memoryBytes: 8 * 2 ** 30,
    parts: new Set(PARTS), lagRuns: LAG_RUNS.map((r) => r.name), seconds: 120, warmup: 10, stops: [1, 10, 60], sizes: [1e6, 1e7, 1e8], bigRows: 1e7,
    pollSeconds: 5, polls: 6, queryClients: 4, reserveGb: 10, quietLoad: 1.0, quietWaitMinutes: 30, label: "a machine not named (--label)", disk: "not named (--disk)",
    out: path.join(os.tmpdir(), "bench-latency.json"), probeMs: 50,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const v = (): string => { const x = argv[++i]; if (x === undefined) throw new Usage(`${a} needs a value`); return x; };
    const num = (): number => { const s = v(), n = Number(s); if (!Number.isFinite(n) || n <= 0) throw new Usage(`${a} ${s}: a positive number`); return n; };
    switch (a) {
      case "--pg-bin": o.pgBin = path.resolve(v()); break;
      case "--pg-data": o.pgData = path.resolve(v()); break;
      case "--work": o.work = path.resolve(v()); break;
      case "--memory": o.memoryBytes = parseMemory(v()); break;
      case "--parts": {
        const ps = v().split(",");
        for (const p of ps) if (!PARTS.includes(p)) throw new Usage(`--parts ${p}: one of ${PARTS.join(", ")}`);
        o.parts = new Set(ps);
        break;
      }
      case "--lag-runs": {
        const rs = v().split(",");
        for (const r of rs) if (!LAG_RUNS.some((x) => x.name === r)) throw new Usage(`--lag-runs ${r}: one of ${LAG_RUNS.map((x) => x.name).join(", ")}`);
        o.lagRuns = rs;
        break;
      }
      case "--seconds": o.seconds = num(); break;
      case "--warmup": o.warmup = num(); break;
      case "--stops": o.stops = v().split(",").map((s) => { const n = Number(s); if (!Number.isFinite(n) || n <= 0) throw new Usage(`--stops ${s}: minutes, a positive number`); return n; }); break;
      case "--sizes": o.sizes = v().split(",").map(parseCount).sort((x, y) => x - y); break;
      case "--big-rows": o.bigRows = parseCount(v()); break;
      case "--poll-interval": o.pollSeconds = parseInterval(v()); break;
      case "--polls": o.polls = Math.round(num()); break;
      case "--query-clients": o.queryClients = Math.round(num()); break;
      case "--reserve-gb": o.reserveGb = num(); break;
      case "--quiet-load": o.quietLoad = num(); break;
      case "--quiet-wait": o.quietWaitMinutes = num(); break;
      case "--probe-ms": { const s = v(), n = Number(s); if (!Number.isFinite(n) || n < 0) throw new Usage(`--probe-ms ${s}: milliseconds, 0 or more`); o.probeMs = n; break; }
      case "--label": o.label = v(); break;
      case "--disk": o.disk = v(); break;
      case "--out": o.out = path.resolve(v()); break;
      case "--help": case "-h":
        process.stdout.write(fs.readFileSync(SCRIPT, "utf8").split(" */")[0]!.replace(/^#!.*\n\/\*\*\n/, "").replace(/^ \* ?/gm, "") + "\n");
        process.exit(0);
        break;
      default: throw new Usage(`unknown option ${a} (--latency --help lists them)`);
    }
  }
  if (o.memoryBytes < 2 * 2 ** 30) throw new Usage("--memory: at least 2GiB (Mason's engine gets half)");
  return o;
}

// --------------------------------------------------------------------------------------------- the statistics

export interface LagStats { n: number; p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number; meanMs: number }
export function lagStats(lags: readonly number[]): LagStats {
  const s = [...lags].sort((a, b) => a - b);
  const mean = s.length ? s.reduce((a, b) => a + b, 0) / s.length : NaN;
  return { n: s.length, p50Ms: round(percentile(s, 50), 1), p95Ms: round(percentile(s, 95), 1), p99Ms: round(percentile(s, 99), 1), maxMs: round(s[s.length - 1] ?? NaN, 1), meanMs: round(mean, 1) };
}

/** what the load process measured: per transaction (by its index in the run) when its COMMIT returned (`ack`), when
 *  a probe first saw all its rows (`seen`, NaN never), when it was due and when it started; times are epoch ms */
export interface LoadResult {
  t0: number; ack: number[]; seen: number[]; due: number[]; started: number[]; partial: number; probeRttMs: { n: number; p50: number; p99: number };
  probeErrors: number; writeErrors: number; loopDelayP99Ms: number; queries: { n: number; p50Ms: number; p95Ms: number; errors: number } | null;
}

/** the lags of the transactions whose COMMIT returned in [from, to) (epoch ms), and how many of them were never seen */
export function lagsBetween(r: Pick<LoadResult, "ack" | "seen">, from: number, to: number): { lags: number[]; unseen: number } {
  const lags: number[] = [];
  let unseen = 0;
  for (let i = 0; i < r.ack.length; i++) {
    const a = r.ack[i]!;
    if (!(a >= from && a < to)) continue;
    const s = r.seen[i]!;
    if (Number.isFinite(s)) lags.push(Math.max(0, s - a)); else unseen++;
  }
  return { lags, unseen };
}

/**
 * A RESTART'S CATCH-UP, from what the load measured (epoch ms):
 *  - `backlogMs`: from the restart until every transaction committed before it is seen;
 *  - `caughtUpMs`: from the restart until the first moment t at which every transaction committed before t − threshold
 *    is seen (the lag back under the threshold), stepped every 50 ms;
 * null when it never happened in what was measured.
 */
export function catchUp(r: Pick<LoadResult, "ack" | "seen">, restartAt: number, thresholdMs: number, endAt: number): { backlogMs: number | null; caughtUpMs: number | null } {
  const order = r.ack.map((_, i) => i).filter((i) => Number.isFinite(r.ack[i]!)).sort((x, y) => r.ack[x]! - r.ack[y]!);
  let backlog = -Infinity, never = false;
  for (const i of order) {
    if (r.ack[i]! >= restartAt) break;
    const s = r.seen[i]!;
    if (!Number.isFinite(s)) { never = true; break; }
    backlog = Math.max(backlog, s);
  }
  const backlogMs = never ? null : round(Math.max(0, backlog - restartAt), 0);
  // the running most of `seen` over the commits in order: M[k] is the latest sight of the first k commits
  const runMax: number[] = [];
  let m = -Infinity;
  for (const i of order) { const s = r.seen[i]!; m = Math.max(m, Number.isFinite(s) ? s : Infinity); runMax.push(m); }
  let k = 0;
  for (let t = restartAt; t <= endAt; t += 50) {
    while (k < order.length && r.ack[order[k]!]! < t - thresholdMs) k++;
    if (k === 0 || runMax[k - 1]! <= t) return { backlogMs, caughtUpMs: round(t - restartAt, 0) };
  }
  return { backlogMs, caughtUpMs: null };
}

/** a statement of Mason's role in the source's log: when it ended (epoch ms), how long it took, and its text */
export interface LoggedStatement { endMs: number; ms: number; text: string }
/** the source's log lines (log_line_prefix '%m [%p] %u ', log_timezone UTC) of `role`'s statements with their durations */
export function statementsOf(logText: string, role: string): LoggedStatement[] {
  const out: LoggedStatement[] = [];
  const re = new RegExp(`^(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d:\\d\\d\\.\\d{3}) UTC \\[\\d+\\] ${role} LOG:  duration: ([\\d.]+) ms  (.*)$`);
  for (const line of logText.split("\n")) {
    const m = re.exec(line);
    if (m === null) continue;
    out.push({ endMs: Date.parse(`${m[1]!.replace(" ", "T")}Z`), ms: Number(m[2]), text: m[3]! });
  }
  return out;
}

/** a poll on the source: its statements, grouped by a pause of `gapMs` or more between them, kept when one of them
 *  reads `table` by its xmin; `scanMs` that read's time (its parse and its COPY), `statementsMs` every statement of
 *  the pass, `spanMs` from the first's start to the last's end */
export interface SourcePoll { startMs: number; spanMs: number; statementsMs: number; scanMs: number }
export function pollsOnSource(statements: readonly LoggedStatement[], table: string, gapMs = 1000): SourcePoll[] {
  const s = [...statements].map((x) => ({ ...x, startMs: x.endMs - x.ms })).sort((a, b) => a.startMs - b.startMs);
  const groups: Array<typeof s> = [];
  let lastEnd = -Infinity;
  for (const x of s) {
    if (x.startMs - lastEnd >= gapMs || groups.length === 0) groups.push([]);
    groups[groups.length - 1]!.push(x);
    lastEnd = Math.max(lastEnd, x.endMs);
  }
  const reads = (x: { text: string }): boolean => x.text.includes(`"public"."${table}"`) && x.text.includes("xmin");
  return groups.filter((g) => g.some(reads)).map((g) => ({
    startMs: g[0]!.startMs,
    spanMs: round(Math.max(...g.map((x) => x.endMs)) - g[0]!.startMs, 1),
    statementsMs: round(g.reduce((a, x) => a + x.ms, 0), 1),
    scanMs: round(g.filter(reads).reduce((a, x) => a + x.ms, 0), 1),
  }));
}

// --------------------------------------------------------------------------------------------- the result

export interface QuietCheck { load1: number; waitedSeconds: number; quiet: boolean; others: Others }
/** what else is on the machine: other Postgres clusters, how many of their sessions are running a statement, and test runs */
export interface Others { clusters: number; busySessions: number; testRuns: number }
export interface LagResult extends LagStats {
  name: string; change: string; against: string | null; rate: number; rowsPerTx: number; table: string; tableRows: number;
  seconds: number; achievedRate: number; lateStarts: number; unseen: number; partial: number; probeRttP50Ms: number; probeRttP99Ms: number;
  loopDelayP99Ms: number; writeErrors: number; probeErrors: number; queries: LoadResult["queries"]; quiet: QuietCheck;
}
export interface BacklogStop {
  minutes: number; steady: LagStats; thresholdMs: number; transactionsWhileStopped: number; slotWalBytes: number | null;
  answeringMs: number; backlogMs: number | null; caughtUpMs: number | null; after: LagStats; unseen: number; quiet: QuietCheck;
}
export interface FirstSyncResult {
  table: string; rows: number; sourceBytes: number; syncSeconds: number; before: LagStats; during: LagStats; after: LagStats; unseen: number; quiet: QuietCheck;
}
export interface PollSize {
  rows: number; table: string; sourceBytes: number; masonBytes: number; firstSyncSeconds: number; intervalSeconds: number;
  polls: Array<{ startedAt: string; spanMs: number; statementsMs: number; scanMs: number; masonMs: number | null }>;
  betweenMs: { median: number; min: number; max: number }; scanMs: { median: number }; statementsMs: { median: number }; masonMs: { median: number } | null;
  lag: LagStats; unseen: number; quiet: QuietCheck;
}
export interface LatencyFixture {
  mode: "latency"; version: 1; date: string; label: string; disk: string; script: string;
  machine: { cpus: number; cpuModel: string; memoryGiB: number; kernel: string; arch: string };
  postgres: { version: string; settings: Record<string, string> };
  mason: { commit: string; engineMemory: string; node: string }; probeMs: number;
  tables: Array<{ table: string; rows: number; sourceBytes: number; madeSeconds: number }>;
  lag: LagResult[];
  backlog: { load: typeof STEADY; table: string; stops: BacklogStop[] } | null;
  firstSync: FirstSyncResult | null;
  poll: { intervalSeconds: number; writeRate: number; sizes: PollSize[]; skipped: Array<{ rows: number; why: string }> } | null;
  skipped: string[];
}

function writeResult(file: string, f: LatencyFixture): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(f, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

// --------------------------------------------------------------------------------------------- the machine

/** the processes on the machine that would load it beside the measurement, not this run's, counted and never named:
 *  Postgres clusters (their postmasters), their sessions running a statement (a backend's title is `postgres: <user>
 *  <database> <host> <what it does>`, `idle` when it waits), and test or gate runs */
function othersOnMachine(ourPostmaster: number | null): Others {
  const ps = spawnSync("ps", ["-eo", "pid=,ppid=,args="], { encoding: "utf8" });
  if (ps.status !== 0) throw new Error(`ps: ${ps.stderr.trim()}`);
  const rows = ps.stdout.split("\n").filter(Boolean).map((l) => { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)!; return { pid: Number(m[1]), ppid: Number(m[2]), args: m[3]! }; });
  const parent = new Map(rows.map((r) => [r.pid, r.ppid]));
  const under = (pid: number, root: number): boolean => { for (let p: number | undefined = pid; p !== undefined && p > 1; p = parent.get(p)) if (p === root) return true; return false; };
  // this run's: its own processes, its cluster's, and the shells that started it (their command line names it)
  const ancestors = new Set<number>();
  for (let p: number | undefined = process.ppid; p !== undefined && p > 1; p = parent.get(p)) ancestors.add(p);
  const ours = (pid: number): boolean => ancestors.has(pid) || under(pid, process.pid) || (ourPostmaster !== null && under(pid, ourPostmaster));
  // a cluster is its postmaster (its children are its own processes): one started with -D, not this run's
  const postgres = rows.filter((r) => /^\S*\/postgres\s+-D\s/.test(r.args) && !ours(r.pid) && !(ourPostmaster !== null && r.pid === ourPostmaster));
  const busy = rows.filter((r) => busySession(r.args) && !ours(r.pid));
  const tests = rows.filter((r) => /node .*(--test\b|gate-slot|scripts\/gate\.ts|bench-)/.test(r.args) && !ours(r.pid) && r.pid !== process.pid);
  return { clusters: postgres.length, busySessions: busy.length, testRuns: tests.length };
}

/** waits until the machine is quiet (the load average under --quiet-load, no other cluster's session running a
 *  statement, no other test run; an idle cluster is counted and does not wait), at most --quiet-wait; what it found is
 *  recorded either way */
async function quietMachine(o: LatencyOptions, postmaster: number | null, log: (l: string) => void): Promise<QuietCheck> {
  const t = Date.now();
  let said = false;
  for (;;) {
    const load1 = os.loadavg()[0]!;
    const others = othersOnMachine(postmaster);
    const quiet = load1 < o.quietLoad && others.busySessions === 0 && others.testRuns === 0;
    if (quiet || Date.now() - t > o.quietWaitMinutes * 60_000) {
      if (!quiet) log(`  the machine is not quiet after ${o.quietWaitMinutes} minutes (${othersText(load1, others)}): measured anyway, and recorded`);
      return { load1: round(load1, 2), waitedSeconds: round((Date.now() - t) / 1000, 0), quiet, others };
    }
    if (!said) { log(`  waiting for a quiet machine (${othersText(load1, others)})…`); said = true; }
    await pause(10_000);
  }
}

/** a Postgres session's process title while it runs a statement: `postgres: <user> <database> <host>(<port>) <what>`,
 *  where <what> is `idle` while it waits; a background process (`postgres: checkpointer`) is none */
export const busySession = (title: string): boolean => /^postgres: \S+ \S+ (\S+\(\d+\)|\[local\]) (?!idle)\S/.test(title);
const othersText = (load1: number, o: Others): string => `load ${load1.toFixed(2)}, ${o.clusters} other Postgres cluster(s) with ${o.busySessions} session(s) running, ${o.testRuns} test run(s)`;

function freeBytes(dir: string): number {
  const s = fs.statfsSync(dir);
  return s.bavail * s.bsize;
}
function duBytes(dir: string): number {
  const r = spawnSync("du", ["-sb", dir], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`du ${dir}: ${r.stderr.trim()}`);
  return Number(r.stdout.split(/\s/)[0]);
}

// --------------------------------------------------------------------------------------------- the cluster

interface Cluster { url: string; masonUrl: string; data: string; bin: string; postmaster: () => number | null; asPostgres: string[] }

/** a command as the cluster's owner: the postgres user when this runs as root (initdb refuses root), else this user */
function clusterCommand(asPostgres: string[], bin: string, args: string[]): { cmd: string; args: string[] } {
  return asPostgres.length ? { cmd: asPostgres[0]!, args: [...asPostgres.slice(1), bin, ...args] } : { cmd: bin, args };
}
function runChecked(cmd: string, args: string[], what: string): string {
  const r = spawnSync(cmd, args, { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${what}: ${(r.stderr || r.stdout).trim().slice(0, 2000)}`);
  return r.stdout;
}

async function startCluster(o: LatencyOptions, log: (l: string) => void): Promise<Cluster> {
  const bin = (p: string): string => path.join(o.pgBin, p);
  if (!fs.existsSync(bin("initdb"))) throw new Usage(`--pg-bin ${o.pgBin}: no initdb there (install PostgreSQL 18, or name its bin folder)`);
  if (fs.existsSync(o.pgData)) throw new Usage(`--pg-data ${o.pgData} exists already: a run's cluster is made there and removed at the end; remove it if it is a bench's, or name another`);
  const root = process.getuid?.() === 0;
  const asPostgres = root ? ["runuser", "-u", "postgres", "--"] : [];
  const pwFile = path.join(path.dirname(o.pgData), `.bench-latency-pw-${process.pid}`);
  const superPassword = randomBytes(18).toString("hex"), masonPassword = randomBytes(18).toString("hex");
  fs.writeFileSync(pwFile, superPassword + "\n", { mode: 0o600 });
  try {
    if (root) runChecked("chown", ["postgres", pwFile], "chown the password file");
    const init = clusterCommand(asPostgres, bin("initdb"), ["-D", o.pgData, "-U", "postgres", "--auth-local=trust", "--auth-host=scram-sha-256", `--pwfile=${pwFile}`, "-E", "UTF8", "--locale=C.UTF-8"]);
    const r = spawnSync(init.cmd, init.args, { encoding: "utf8" });
    if (r.status !== 0) throw new Usage(`initdb ${o.pgData}: ${(r.stderr || r.stdout).trim().slice(0, 1000)}${root ? " (as root the cluster runs as the postgres user: --pg-data must be a folder it can reach, such as /var/lib/postgresql/bench-latency)" : ""}`);
  } finally { fs.rmSync(pwFile, { force: true }); }
  // from here a failure removes the cluster it made (stopped first if it started)
  try { return await configureCluster(o, asPostgres, superPassword, masonPassword, log); }
  catch (e) {
    try { stopCluster({ data: o.pgData, bin: o.pgBin, asPostgres }, log); }
    catch (x) { log(`removing the cluster that did not start: ${(x as Error).message}`); }
    throw e;
  }
}

async function configureCluster(o: LatencyOptions, asPostgres: string[], superPassword: string, masonPassword: string, log: (l: string) => void): Promise<Cluster> {
  const bin = (p: string): string => path.join(o.pgBin, p);
  const port = await freePort();
  const settings: Record<string, string> = {
    ...replicaSettings(o.memoryBytes, os.cpus().length),
    port: String(port), listen_addresses: "'127.0.0.1'", unix_socket_directories: `'${o.pgData}'`,
    wal_level: "logical", max_wal_senders: "10", max_replication_slots: "10",
    log_line_prefix: "'%m [%p] %u '", log_timezone: "'UTC'", timezone: "'UTC'",
  };
  for (const k of ["shared_buffers", "effective_cache_size", "work_mem", "maintenance_work_mem", "max_wal_size"]) settings[k] = `'${settings[k]}'`;
  const conf = Object.entries(settings).map(([k, v]) => `${k} = ${v}`).join("\n") + "\n";
  const confFile = path.join(o.pgData, "postgresql.conf");
  const append = clusterCommand(asPostgres, "/bin/sh", ["-c", `cat >> '${confFile}'`]);
  const w = spawnSync(append.cmd, append.args, { input: conf, encoding: "utf8" });
  if (w.status !== 0) throw new Error(`writing ${confFile}: ${w.stderr.trim()}`);
  const start = clusterCommand(asPostgres, bin("pg_ctl"), ["-D", o.pgData, "-l", path.join(o.pgData, "server.log"), "-w", "-t", "120", "start"]);
  runChecked(start.cmd, start.args, "pg_ctl start");
  const url = `postgres://postgres:${superPassword}@127.0.0.1:${port}/postgres`;
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try {
    await c.query(`CREATE ROLE ${MASON_ROLE} LOGIN REPLICATION PASSWORD '${masonPassword}'`);
    // every statement of Mason's role in the log with its duration: a poll's time on the source (`pollsOnSource`)
    await c.query(`ALTER ROLE ${MASON_ROLE} SET log_min_duration_statement = 0`);
    await c.query(`CREATE DATABASE ${DATABASE}`);
    // Mason makes its own publication of the tables it owns (CREATE PUBLICATION needs CREATE on the database)
    await c.query(`GRANT CREATE ON DATABASE ${DATABASE} TO ${MASON_ROLE}`);
  } finally { await c.end(); }
  log(`a Postgres cluster in ${o.pgData} on 127.0.0.1:${port}: wal_level=logical, shared_buffers ${settings.shared_buffers!.replace(/'/g, "")}`);
  const pidFile = path.join(o.pgData, "postmaster.pid");
  return {
    url: withDb(url, DATABASE), masonUrl: `postgres://${MASON_ROLE}:${masonPassword}@127.0.0.1:${port}/${DATABASE}?sslmode=disable`, data: o.pgData, bin: o.pgBin, asPostgres,
    postmaster: () => { try { return Number(fs.readFileSync(pidFile, "utf8").split("\n")[0]); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return null; throw e; } },
  };
}

function stopCluster(c: Pick<Cluster, "data" | "bin" | "asPostgres">, log: (l: string) => void): void {
  if (fs.existsSync(path.join(c.data, "postmaster.pid"))) {
    const stop = clusterCommand(c.asPostgres, path.join(c.bin, "pg_ctl"), ["-D", c.data, "-m", "fast", "-w", "stop"]);
    runChecked(stop.cmd, stop.args, "pg_ctl stop");
  }
  fs.rmSync(c.data, { recursive: true, force: true });
  log(`stopped the cluster and removed ${c.data}`);
}

const withDb = (url: string, db: string): string => { const u = new URL(url); u.pathname = `/${db}`; return u.toString(); };

async function sql<T = Record<string, unknown>>(url: string, text: string): Promise<T[]> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  try { return (await c.query(text)).rows as T[]; } finally { await c.end(); }
}

// --------------------------------------------------------------------------------------------- Mason

interface Mason {
  dir: string; name: string; pgPort: number; password: string | null;
  /** spawns `mason serve`; resolves with the time (epoch ms) its /healthz first answered */
  start(): Promise<number>;
  stop(): Promise<void>;
  cli(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }>;
  ready(): Promise<void>;
  client(): pg.ClientConfig;
  logText(): string;
}

/** `mason serve` from this checkout for one project: `sources` its sources file; its folder `dir` (project/, data/,
 *  serve.log). Its secrets are in its environment, never on a command line */
async function masonProject(o: LatencyOptions, cluster: Cluster, name: string, sources: string, log: (l: string) => void): Promise<Mason> {
  const dir = path.join(o.work, `bench-latency-${name}-${process.pid}`);
  if (fs.existsSync(dir)) throw new Usage(`${dir} exists already: remove it if it is a bench's`);
  fs.mkdirSync(path.join(dir, "project", "sources"), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(dir, "data"), { mode: 0o700 });
  fs.writeFileSync(path.join(dir, "project", "sources", "bench.yml"), sources);
  const [pgPort, health, ui] = [await freePort(), await freePort(), await freePort()];
  const env: NodeJS.ProcessEnv = {
    ...process.env, DATABASE_URL: cluster.masonUrl, MASON_API_KEY: randomBytes(24).toString("hex"), MASON_PROJECT: path.join(dir, "project"),
    MASON_DATA: path.join(dir, "data"), MASON_NAME: `bench_${name.replace(/-/g, "_")}`, MASON_PG_PORT: String(pgPort), MASON_HEALTH_PORT: String(health),
    MASON_HEALTH_HOST: "127.0.0.1", MASON_UI_PORT: String(ui), MASON_DUCKDB_MEMORY: `${Math.floor(o.memoryBytes / 2 / 2 ** 20)}MiB`, MASON_STATEMENT_TIMEOUT: "0",
  };
  const logFile = path.join(dir, "serve.log");
  let child: ChildProcess | null = null;
  let password: string | null = null;
  const cli = (args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> => new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [MAIN, ...args], { cwd: path.join(dir, "data"), env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    p.stdout.on("data", (d: Buffer) => { stdout += d.toString(); });
    p.stderr.on("data", (d: Buffer) => { stderr += d.toString(); });
    p.on("error", reject);
    p.on("close", (status) => resolve({ status, stdout, stderr }));
  });
  const m: Mason = {
    dir, name, pgPort, get password() { return password; },
    async start() {
      if (child !== null) throw new Error(`Mason ${name} is running already (a bench bug)`);
      // the run is ending: never start Mason again beside the cleanup
      ABORT.signal.throwIfAborted();
      const out = fs.openSync(logFile, "a");
      const t = now();
      child = spawn(process.execPath, [MAIN, "serve"], { cwd: path.join(dir, "data"), env, stdio: ["ignore", out, out] });
      fs.closeSync(out);
      const c = child;
      c.on("exit", () => { if (child === c) child = null; });
      for (;;) {
        if (child === null) throw new Error(`Mason ${name} stopped before it answered: ${logFile} says why:\n${tail(logFile, 30)}`);
        const ok = await fetch(`http://127.0.0.1:${health}/healthz`).then((r) => r.ok, () => false);
        if (ok) return now();
        if (now() - t > 15 * 60_000) throw new Error(`Mason ${name} did not answer /healthz in 15 minutes:\n${tail(logFile, 30)}`);
        await pause(100);
      }
    },
    async stop() {
      const c = child;
      if (c === null) return;
      // stopped already (Ctrl-C reached it too): nothing to wait for
      if (c.exitCode !== null || c.signalCode !== null) { child = null; return; }
      const exited = new Promise<void>((r) => c.once("exit", () => r()));
      c.kill("SIGTERM");
      const t = setTimeout(() => { log(`  Mason ${name} did not stop in 3 minutes after SIGTERM: killed`); c.kill("SIGKILL"); }, 180_000);
      await exited;
      clearTimeout(t);
    },
    cli,
    async ready() {
      const w = await cli(["wait", "--timeout", "12h", "--json"]);
      const j = ((): { ready?: boolean } | null => { try { return JSON.parse(w.stdout) as { ready?: boolean }; } catch { return null; } })();
      if (w.status !== 0 || j?.ready !== true) throw new Error(`Mason ${name}'s first sync did not finish (mason wait exit ${w.status}): ${(w.stdout || w.stderr).slice(0, 2000)}`);
      if (password === null) {
        const a = await cli(["user", "add", "bench", "--json"]);
        // what mason user add says is never printed: it holds the password
        const u = ((): { password?: unknown } | null => { try { return JSON.parse(a.stdout) as { password?: unknown }; } catch { return null; } })();
        if (a.status !== 0 || typeof u?.password !== "string") throw new Error(`mason user add bench failed (exit ${a.status}): ${a.stderr.trim().slice(0, 500)}`);
        password = u.password;
      }
      // the listener's catalog starts at its first session (seconds, on Mason's event loop): before anything is timed
      const c = new pg.Client(m.client());
      await c.connect();
      try { await c.query("SELECT 1"); } finally { await c.end(); }
    },
    client() {
      if (password === null) throw new Error("Mason's bench user is not made yet (a bench bug)");
      return { host: "127.0.0.1", port: pgPort, database: "mason", user: "bench", password };
    },
    logText: () => fs.existsSync(logFile) ? fs.readFileSync(logFile, "utf8") : "",
  };
  LIVE.add(m);
  return m;
}

function tail(file: string, lines: number): string {
  if (!fs.existsSync(file)) return "(no log)";
  return fs.readFileSync(file, "utf8").split("\n").slice(-lines).join("\n");
}

/** the Masons made and not retired yet: what a signal's cleanup retires */
const LIVE = new Set<Mason>();
/** where a retired Mason's log is kept: beside the result (`<out>.logs/`) */
const KEEP_LOGS: { dir: string | null } = { dir: null };

/** drops the project's slot and Mason's publication on the source, once its Mason is stopped, and removes its folder
 *  (its log kept beside the result, for reading after) */
async function retire(m: Mason, cluster: Cluster, log: (l: string) => void): Promise<void> {
  await m.stop();
  LIVE.delete(m);
  const slots = await sql<{ slot_name: string }>(cluster.url, "SELECT slot_name FROM pg_replication_slots WHERE NOT active");
  for (const s of slots) await sql(cluster.url, `SELECT pg_drop_replication_slot('${s.slot_name}')`);
  const pubs = await sql<{ pubname: string }>(cluster.url, "SELECT pubname FROM pg_publication");
  for (const p of pubs) await sql(cluster.url, `DROP PUBLICATION "${p.pubname}"`);
  const left = await sql<{ n: string }>(cluster.url, "SELECT count(*)::text AS n FROM pg_replication_slots");
  if (left[0]!.n !== "0") throw new Error(`a replication slot is still on the source after Mason ${m.name} stopped`);
  // its log, without a line per statement and session, beside the result: what Mason said while it was measured
  if (KEEP_LOGS.dir !== null) {
    fs.mkdirSync(KEEP_LOGS.dir, { recursive: true });
    fs.writeFileSync(path.join(KEEP_LOGS.dir, `${m.name}.log`), m.logText().split("\n").filter((l) => !/\[engine\] statement:|\[postgres\] session \d+ (connected|closed)/.test(l)).join("\n"));
  }
  fs.rmSync(m.dir, { recursive: true, force: true });
  log(`  Mason ${m.name} stopped; its slot and publication dropped (${slots.length}, ${pubs.length}), its folder removed`);
}

// --------------------------------------------------------------------------------------------- the load process

interface LoadConfig {
  pg: string; mason: pg.ClientConfig; table: string; rate: number; rowsPerTx: number; txFirst: number; writers: number;
  queries: { clients: number; sql: string[] } | null; drainMs: number; probeMs: number;
}
type FromLoad = { kind: "started"; t0: number } | { kind: "progress"; issued: number; seenThrough: number; oldestUnseenAck: number | null; at: number } | { kind: "result"; result: LoadResult };

/** the load process: started, it writes and probes until the parent says stop; `progress` every 500 ms */
/**
 * A LOAD PROCESS'S LIFE, from its messages and its exit: when it started, its progress, its result, and `ended`, which
 * rejects when it exits before its result (a signal, a crash) and never settles otherwise. Every promise here has a
 * handler from the start: a load process that dies early fails the part waiting on it (through `ended`, which the run's
 * waits race), never the whole process by an unhandled rejection that skips the cleanup.
 */
export interface LoadWatch {
  t0: Promise<number>; result: Promise<LoadResult>; ended: Promise<never>;
  last(): Extract<FromLoad, { kind: "progress" }> | null;
  /** why it ended early, once it has */
  death(): Error | null;
}
export function watchLoad(child: { on(event: "message", f: (m: FromLoad) => void): unknown; on(event: "exit", f: (code: number | null, signal: NodeJS.Signals | null) => void): unknown }): LoadWatch {
  let last: Extract<FromLoad, { kind: "progress" }> | null = null, death: Error | null = null, done = false;
  let started: (t: number) => void = () => undefined, resolve: (r: LoadResult) => void = () => undefined;
  let rejectT0: (e: Error) => void = () => undefined, reject: (e: Error) => void = () => undefined, end: (e: Error) => void = () => undefined;
  const t0 = new Promise<number>((r, j) => { started = r; rejectT0 = j; });
  const result = new Promise<LoadResult>((r, j) => { resolve = r; reject = j; });
  const ended = new Promise<never>((_, j) => { end = j; });
  // handled here, so an early end is never an unhandled rejection; whoever awaits each still gets the error
  for (const p of [t0, result, ended]) p.then(undefined, (e: Error) => { death ??= e; });
  child.on("message", (m: FromLoad) => {
    if (m.kind === "started") started(m.t0);
    else if (m.kind === "progress") last = m;
    else { done = true; resolve(m.result); }
  });
  child.on("exit", (code, signal) => {
    if (done) return;
    const e = new Error(`the load process ended (${signal ?? `exit ${code}`}) before its result`);
    rejectT0(e); reject(e); end(e);
  });
  return { t0, result, ended, last: () => last, death: () => death };
}

class Load {
  private readonly child: ChildProcess;
  private readonly watch: LoadWatch;
  constructor(cfg: LoadConfig) {
    this.child = fork(SCRIPT, ["--load-worker"], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
    this.watch = watchLoad(this.child);
    // its end ends the run's waits (`pause`), so a part never goes on without its load
    this.watch.ended.then(undefined, (e: Error) => endRun(e));
    this.child.send(cfg);
  }
  get last(): Extract<FromLoad, { kind: "progress" }> | null { return this.watch.last(); }
  get t0(): Promise<number> { return Promise.race([this.watch.t0, this.watch.ended]); }
  async stop(): Promise<LoadResult> {
    if (this.watch.death() === null && this.child.connected) this.child.send("stop");
    return this.watch.result;
  }
  /** for a run that ends early: the process stopped, its result never asked for */
  kill(): void { if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL"); }
}

async function loadWorker(cfg: LoadConfig): Promise<LoadResult> {
  const send = (m: FromLoad): void => { process.send!(m); };
  const loop = monitorEventLoopDelay({ resolution: 10 });
  loop.enable();
  let lastSaid = "";
  const said = (l: string): void => { if (l !== lastSaid) { lastSaid = l; process.stderr.write(`bench load: ${l}\n`); } };
  const writers: pg.Client[] = [];
  for (let i = 0; i < cfg.writers; i++) {
    const c = new pg.Client({ connectionString: cfg.pg });
    // a connection's error (the cluster stopping) fails the write in flight too, which the writer counts
    c.on("error", (e: Error) => said(`a writer's connection: ${e.message}`));
    await c.connect();
    writers.push(c);
  }
  const insert = INSERT_SQL(cfg.table);
  const ack: number[] = [], seen: number[] = [], due: number[] = [], started: number[] = [];
  let next = 0, stopping = false, writeErrors = 0;
  const t0 = now() + 200;
  const gap = 1000 / cfg.rate;
  send({ kind: "started", t0 });
  // WRITERS: each takes the next transaction, waits for its time, and commits it (open loop: at most `writers` at once)
  const writer = async (c: pg.Client): Promise<void> => {
    while (!stopping) {
      const i = next++;
      const at = t0 + i * gap;
      due[i] = at; seen[i] = NaN; ack[i] = NaN; started[i] = NaN;
      const wait = at - now();
      if (wait > 1) await sleep(wait);
      // taken but not started when the stop came: never issued (`started` NaN)
      if (stopping) return;
      started[i] = now();
      try { await c.query(insert, [cfg.txFirst + i, cfg.rowsPerTx]); ack[i] = now(); }
      catch (e) { writeErrors++; failed.add(i); process.stderr.write(`bench load: a write failed: ${(e as Error).message}\n`); }
    }
  };
  // THE PROBE: through Mason, back to back; reconnects while Mason is down
  let through = 0;   // transactions 0..through-1 are all seen
  const rtts: number[] = [];
  let probeErrors = 0, partial = 0, probing = true, written = false;
  const failed = new Set<number>();
  // nothing more to wait for: seen, its write failed, or never started (the stop came first)
  const settled = (i: number): boolean => Number.isFinite(seen[i]!) || failed.has(i) || (written && !Number.isFinite(ack[i]!));
  const partialSeen = new Set<number>();
  let lastProbe = 0;
  const probe = async (): Promise<void> => {
    let c: pg.Client | null = null;
    while (probing) {
      try {
        // a connection's error (Mason stopped) fails the query in flight too, which the catch below counts
        if (c === null) { const n = new pg.Client(cfg.mason); n.on("error", (e: Error) => { said(`the probe's connection: ${e.message}`); }); c = n; await c.connect(); }
        const t = now();
        // one probe every `probeMs` at most: the probe's own load on Mason kept light
        if (t - lastProbe < cfg.probeMs) { await sleep(cfg.probeMs - (t - lastProbe)); continue; }
        lastProbe = t;
        const r = await c.query<{ tx: string; n: string }>(`SELECT tx, count(*) AS n FROM public.${cfg.table} WHERE tx >= ${cfg.txFirst + through} GROUP BY tx`);
        const back = now();
        rtts.push(back - t);
        for (const row of r.rows) {
          const i = Number(row.tx) - cfg.txFirst;
          if (i < 0 || i >= next || Number.isFinite(seen[i])) continue;
          if (Number(row.n) === cfg.rowsPerTx) seen[i] = back;
          else if (!partialSeen.has(i)) { partialSeen.add(i); partial++; }
        }
        while (through < next && settled(through)) through++;
      } catch (e) {
        // Mason stopped (the backlog part) or restarting: counted, said once a kind, and tried again
        probeErrors++;
        said(`the probe: ${(e as Error).message}`);
        if (c !== null) { const old = c; c = null; await old.end().catch((x: Error) => said(`closing the probe: ${x.message}`)); }
        await sleep(100);
      }
    }
    if (c !== null) await c.end();
  };
  // QUERIES BESIDE: through Mason, each client round robin
  const qTimes: number[] = [];
  let qErrors = 0;
  const querier = async (k: number): Promise<void> => {
    const c = new pg.Client(cfg.mason);
    c.on("error", (e: Error) => said(`a querying client's connection: ${e.message}`));
    await c.connect();
    try {
      for (let j = k; !stopping; j++) {
        const t = now();
        try { await c.query(cfg.queries!.sql[j % cfg.queries!.sql.length]!); qTimes.push(now() - t); }
        catch (e) { qErrors++; process.stderr.write(`bench load: a query failed: ${(e as Error).message}\n`); }
      }
    } finally { await c.end(); }
  };
  const progress = setInterval(() => {
    // the oldest commit not seen yet (a write in flight has no commit yet)
    let i = through;
    while (i < next && (settled(i) || !Number.isFinite(ack[i]!))) i++;
    send({ kind: "progress", issued: next, seenThrough: through, oldestUnseenAck: i < next ? ack[i]! : null, at: now() });
  }, 500);
  const probing$ = probe();
  const writing = Promise.all(writers.map(writer));
  const querying = cfg.queries === null ? Promise.resolve([]) : Promise.all(Array.from({ length: cfg.queries.clients }, (_, k) => querier(k)));
  await new Promise<void>((r) => process.once("message", (m) => { if (m === "stop") r(); }));
  stopping = true;
  await writing;
  written = true;
  await querying;
  // DRAIN: the probe goes on until every transaction committed is seen, or `drainMs`
  const drainEnd = now() + cfg.drainMs;
  while (now() < drainEnd && !Array.from({ length: next - through }, (_, k) => through + k).every(settled)) await sleep(50);
  probing = false;
  await probing$;
  clearInterval(progress);
  for (const c of writers) await c.end();
  loop.disable();
  const n = Math.min(next, ack.length);
  const sortedRtt = rtts.sort((a, b) => a - b);
  const qs = qTimes.sort((a, b) => a - b);
  return {
    t0, ack: ack.slice(0, n), seen: seen.slice(0, n), due: due.slice(0, n), started: started.slice(0, n), partial,
    probeRttMs: { n: rtts.length, p50: round(percentile(sortedRtt, 50), 2), p99: round(percentile(sortedRtt, 99), 2) },
    probeErrors, writeErrors, loopDelayP99Ms: round(loop.percentile(99) / 1e6, 1),
    queries: cfg.queries === null ? null : { n: qs.length, p50Ms: round(percentile(qs, 50), 0), p95Ms: round(percentile(qs, 95), 0), errors: qErrors },
  };
}

/** the result's JSON over IPC: NaN (never seen) is sent as null */
const fromWire = (r: LoadResult): LoadResult => ({ ...r, seen: r.seen.map((x) => x ?? NaN), ack: r.ack.map((x) => x ?? NaN), started: r.started.map((x) => x ?? NaN) });

// --------------------------------------------------------------------------------------------- the parts

interface Ctx { o: LatencyOptions; cluster: Cluster; f: LatencyFixture; log: (l: string) => void; nextTx: number; madeTables: Map<number, string> }

const writersFor = (rate: number, rowsPerTx: number): number => Math.min(16, Math.max(2, Math.ceil(rate * rowsPerTx / 100)));

async function rowsOf(ctx: Ctx, table: string): Promise<number> {
  return Number((await sql<{ n: string }>(ctx.cluster.url, `SELECT count(*)::text AS n FROM public.${table}`))[0]!.n);
}

/** one steady load for `seconds` (+ its warm-up), its lag measured over what committed after the warm-up */
async function steadyLoad(ctx: Ctx, label: string, mason: Mason, table: string, rate: number, rowsPerTx: number, totalSeconds: number, queries: LoadConfig["queries"],
  during?: (load: Load, t0: number) => Promise<void>): Promise<LoadResult> {
  const txFirst = ctx.nextTx;
  const load = new Load({ pg: ctx.cluster.url, mason: mason.client(), table, rate, rowsPerTx, txFirst, writers: writersFor(rate, rowsPerTx), queries, drainMs: DRAIN_MS, probeMs: ctx.o.probeMs });
  let r: LoadResult;
  try {
    const t0 = await load.t0;
    if (during !== undefined) await during(load, t0);
    else await pause(t0 - now() + totalSeconds * 1000);
    r = fromWire(await load.stop());
  } catch (e) {
    // the load died, or the run is ending: its process is stopped, and the error goes on to the run's cleanup
    load.kill();
    throw e;
  }
  ctx.nextTx += r.ack.length + 1;
  // every commit's times, from the load's start, beside the result: to read a run's lag over time
  const raw = `${ctx.o.out}.raw`;
  fs.mkdirSync(raw, { recursive: true });
  const rel = (xs: number[]): Array<number | null> => xs.map((x) => Number.isFinite(x) ? round(x - r.t0, 1) : null);
  fs.writeFileSync(path.join(raw, `${label}.json`), JSON.stringify({ t0: r.t0, due: rel(r.due), started: rel(r.started), ack: rel(r.ack), seen: rel(r.seen) }));
  return r;
}

function summary(r: LoadResult, from: number, to: number): { stats: LagStats; unseen: number } {
  const { lags, unseen } = lagsBetween(r, from, to);
  return { stats: lagStats(lags), unseen };
}
const msText = (x: number): string => !Number.isFinite(x) ? "–" : x >= 1000 ? `${(x / 1000).toFixed(2)} s` : `${x.toFixed(0)} ms`;
const statsText = (s: LagStats): string => `p50 ${msText(s.p50Ms)}, p95 ${msText(s.p95Ms)}, p99 ${msText(s.p99Ms)}, most ${msText(s.maxMs)} (${s.n} commits)`;

async function lagPart(ctx: Ctx, mason: Mason, big: string | null): Promise<void> {
  const { o, log } = ctx;
  for (const name of o.lagRuns) {
    const run = LAG_RUNS.find((r) => r.name === name)!;
    const table = run.table === "big" ? big : "events";
    if (table === null) { ctx.f.skipped.push(`lag run ${name}: no --big-rows table (it was skipped for disk)`); continue; }
    const quiet = await quietMachine(o, ctx.cluster.postmaster(), log);
    const tableRows = await rowsOf(ctx, table);
    const total = runSeconds(o.seconds, o.warmup, run.rate, run.minCommits);
    log(`lag ${name}: ${run.rate} transaction(s) a second of ${run.rowsPerTx} row(s) into ${table} (${tableRows.toLocaleString("en-US")} rows)${run.queries ? `, ${o.queryClients} clients querying beside it` : ""}, ${total.toFixed(0)} s…`);
    const queries = run.queries && big !== null ? { clients: o.queryClients, sql: BESIDE_QUERIES(big) } : null;
    const r = await steadyLoad(ctx, `lag-${name}`, mason, table, run.rate, run.rowsPerTx, total + (run.rate >= 1 ? TAIL_SECONDS : 0), queries);
    const from = r.t0 + o.warmup * 1000, to = r.t0 + total * 1000;
    const { stats, unseen } = summary(r, from, to);
    const measured = r.started.filter((s, i) => Number.isFinite(s) && r.due[i]! >= from && r.due[i]! < to).length;
    const late = r.started.filter((s, i) => Number.isFinite(s) && r.due[i]! >= from && s - r.due[i]! > Math.max(50, 1000 / run.rate)).length;
    const res: LagResult = {
      name, change: run.change.replace("--big-rows", (big ?? "").replace("t_", "")), against: run.against, rate: run.rate, rowsPerTx: run.rowsPerTx, table, tableRows,
      seconds: total - o.warmup, achievedRate: round(measured / (total - o.warmup), 2), lateStarts: late, unseen, partial: r.partial,
      probeRttP50Ms: r.probeRttMs.p50, probeRttP99Ms: r.probeRttMs.p99, loopDelayP99Ms: r.loopDelayP99Ms, writeErrors: r.writeErrors, probeErrors: r.probeErrors,
      queries: r.queries, quiet, ...stats,
    };
    ctx.f.lag.push(res);
    writeResult(o.out, ctx.f);
    log(`  ${statsText(stats)}; ${res.achievedRate}/s achieved, ${late} late, ${unseen} never seen, ${r.partial} seen in part first; probe ${r.probeRttMs.p50} ms${r.queries ? `; queries p50 ${r.queries.p50Ms} ms (${r.queries.n})` : ""}`);
  }
}

async function slotWal(ctx: Ctx): Promise<number | null> {
  const r = await sql<{ b: string | null }>(ctx.cluster.url, "SELECT max(pg_wal_lsn_diff(pg_current_wal_lsn(), confirmed_flush_lsn))::text AS b FROM pg_replication_slots");
  return r[0]?.b === null || r[0] === undefined ? null : Number(r[0].b);
}

async function backlogPart(ctx: Ctx, mason: Mason): Promise<void> {
  const { o, log } = ctx;
  ctx.f.backlog = { load: STEADY, table: "events", stops: [] };
  for (const minutes of o.stops) {
    const quiet = await quietMachine(o, ctx.cluster.postmaster(), log);
    log(`backlog: ${STEADY.rate} transactions a second, Mason stopped for ${minutes} minute(s)…`);
    let stoppedAt = 0, restartAt = 0, answeringAt = 0, endAt = 0, wal: number | null = null, steadyStats: LagStats | null = null, thresholdMs = 0;
    const r = await steadyLoad(ctx, `backlog-${minutes}min`, mason, "events", STEADY.rate, STEADY.rowsPerTx, 0, null, async (load, t0) => {
      await pause(t0 - now() + (o.warmup + 60) * 1000);
      stoppedAt = now();
      await mason.stop();
      await pause(stoppedAt + minutes * 60_000 - now());
      wal = await slotWal(ctx);
      restartAt = now();
      answeringAt = await mason.start();
      // until the oldest transaction not yet seen committed under the threshold ago (or the limit), then 60 s more
      const limit = restartAt + Math.max(CATCH_UP_LIMIT_MS, 3 * minutes * 60_000);
      for (;;) {
        await pause(500);
        const p = load.last;
        if (p !== null && p.at > restartAt && (p.oldestUnseenAck === null || p.at - p.oldestUnseenAck < CATCH_UP_FLOOR_MS)) break;
        if (now() > limit) { log(`  not caught up ${((now() - restartAt) / 60_000).toFixed(0)} minutes after the restart: measured as it is`); break; }
      }
      await pause(60_000);
      endAt = now();
    });
    // the steady lag: what committed until 5 s before the stop (a commit just before it is seen only after the restart)
    const steady = summary(r, r.t0 + o.warmup * 1000, stoppedAt - 5000);
    steadyStats = steady.stats;
    thresholdMs = Math.max(CATCH_UP_FLOOR_MS, 2 * steadyStats.p99Ms);
    const c = catchUp(r, restartAt, thresholdMs, endAt);
    const afterFrom = c.caughtUpMs === null ? endAt - 60_000 : restartAt + c.caughtUpMs;
    const after = summary(r, afterFrom, endAt - 5000);
    const whileStopped = r.ack.filter((a) => a >= stoppedAt && a < restartAt).length;
    const stop: BacklogStop = {
      minutes, steady: steadyStats, thresholdMs, transactionsWhileStopped: whileStopped, slotWalBytes: wal, answeringMs: round(answeringAt - restartAt, 0),
      backlogMs: c.backlogMs, caughtUpMs: c.caughtUpMs, after: after.stats, unseen: steady.unseen + after.unseen, quiet,
    };
    ctx.f.backlog.stops.push(stop);
    writeResult(o.out, ctx.f);
    log(`  ${whileStopped} transactions while stopped (${wal === null ? "?" : (wal / 2 ** 20).toFixed(1)} MiB of WAL held); answering ${msText(stop.answeringMs)} after the restart, ` +
      `the backlog seen ${stop.backlogMs === null ? "never" : msText(stop.backlogMs)}, caught up (lag under ${msText(thresholdMs)}) ${stop.caughtUpMs === null ? "never" : msText(stop.caughtUpMs)}; after: ${statsText(after.stats)}`);
  }
}

async function firstSyncPart(ctx: Ctx, mason: Mason, table: string, rows: number): Promise<void> {
  const { o, log } = ctx;
  const quiet = await quietMachine(o, ctx.cluster.postmaster(), log);
  log(`first sync: ${STEADY.rate} transactions a second into events; ${table} (${rows.toLocaleString("en-US")} rows) added under sync: replication after 60 s…`);
  let addAt = 0, doneAt = 0, endAt = 0;
  const r = await steadyLoad(ctx, "first-sync", mason, "events", STEADY.rate, STEADY.rowsPerTx, 0, null, async (_load, t0) => {
    await pause(t0 - now() + (o.warmup + 60) * 1000);
    addAt = now();
    const a = await mason.cli(["add", table, "--sync", "replication", "--yes", "--json"]);
    if (a.status !== 0) throw new Error(`mason add ${table} failed (exit ${a.status}): ${(a.stdout || a.stderr).slice(0, 2000)}`);
    await mason.ready();
    doneAt = now();
    await pause(60_000);
    endAt = now();
  });
  const before = summary(r, r.t0 + o.warmup * 1000, addAt), during = summary(r, addAt, doneAt), after = summary(r, doneAt, endAt - 5000);
  const bytes = Number((await sql<{ b: string }>(ctx.cluster.url, `SELECT pg_total_relation_size('public.${table}')::text AS b`))[0]!.b);
  ctx.f.firstSync = { table, rows, sourceBytes: bytes, syncSeconds: round((doneAt - addAt) / 1000, 1), before: before.stats, during: during.stats, after: after.stats,
    unseen: before.unseen + during.unseen + after.unseen, quiet };
  writeResult(o.out, ctx.f);
  log(`  synced in ${ctx.f.firstSync.syncSeconds} s; before: ${statsText(before.stats)}; during: ${statsText(during.stats)}; after: ${statsText(after.stats)}`);
}

async function pollPart(ctx: Ctx): Promise<void> {
  const { o, log } = ctx;
  ctx.f.poll ??= { intervalSeconds: o.pollSeconds, writeRate: 1, sizes: [], skipped: [] };
  for (const rows of o.sizes) {
    const table = ctx.madeTables.get(rows);
    if (table === undefined) { ctx.f.poll.skipped.push({ rows, why: "its table was not made: the disk (said above)" }); continue; }
    const free = freeBytes(o.work);
    if (free - rows * MASON_BYTES_PER_ROW * 1.25 < o.reserveGb * 2 ** 30) {
      const why = `Mason's synced data (about ${(rows * MASON_BYTES_PER_ROW / 2 ** 30).toFixed(1)} GiB) would leave less than --reserve-gb ${o.reserveGb} GiB free (${(free / 2 ** 30).toFixed(1)} GiB free)`;
      ctx.f.poll.skipped.push({ rows, why }); log(`poll ${table}: skipped: ${why}`); continue;
    }
    const mason = await masonProject(o, ctx.cluster, `poll-${table}`, `kind: postgres\nurl: \${DATABASE_URL}\nsync: poll ${o.pollSeconds}s\ntables:\n  ${table}: {}\n`, log);
    try {
      log(`poll ${table}: Mason's first sync…`);
      const t = await mason.start();
      await mason.ready();
      const firstSyncSeconds = round((now() - t) / 1000, 1);
      const masonBytes = duBytes(path.join(mason.dir, "data"));
      const quiet = await quietMachine(o, ctx.cluster.postmaster(), log);
      const logFile = path.join(ctx.cluster.data, "server.log");
      log(`  synced in ${firstSyncSeconds} s; a write a second, until ${o.polls} polls are measured…`);
      let from = 0, to = 0;
      const r = await steadyLoad(ctx, `poll-${table}`, mason, table, 1, 1, 0, null, async (_l, t0) => {
        from = t0 + o.warmup * 1000;
        const limit = t0 + 60 * 60_000;
        for (;;) {
          await pause(5000);
          const polls = pollsOnSource(statementsOf(readLog(logFile), MASON_ROLE), table).filter((p) => p.startMs >= from);
          if (polls.length >= o.polls + 1 || now() > limit) break;
        }
        to = now();
      });
      // the commits before the last poll's start: each was read by a poll measured
      const last = pollsOnSource(statementsOf(readLog(logFile), MASON_ROLE), table).filter((p) => p.startMs >= from && p.startMs < to).at(-1);
      const lagTo = last?.startMs ?? to;
      const polls = pollsOnSource(statementsOf(readLog(logFile), MASON_ROLE), table).filter((p) => p.startMs >= from && p.startMs < to);
      const events = masonPolls(await mason.cli(["logs", "--events", "--scheduled", "--json", "-n", "10000"]), table);
      const between = polls.slice(1).map((p, i) => p.startMs - polls[i]!.startMs);
      const sourceBytes = Number((await sql<{ b: string }>(ctx.cluster.url, `SELECT pg_total_relation_size('public.${table}')::text AS b`))[0]!.b);
      const med = (xs: number[]): number => round(percentile([...xs].sort((a, b) => a - b), 50), 1);
      const lag = summary(r, from, lagTo);
      const withMason = polls.map((p) => {
        // Mason's event of the same poll: the one that ended after it started on the source and soonest
        const e = events.filter((x) => x.endMs >= p.startMs).sort((a, b) => a.endMs - b.endMs)[0];
        return { startedAt: new Date(p.startMs).toISOString(), spanMs: p.spanMs, statementsMs: p.statementsMs, scanMs: p.scanMs, masonMs: e === undefined || e.endMs - e.tookMs > p.startMs + p.spanMs ? null : e.tookMs };
      });
      const masonMs = withMason.map((p) => p.masonMs).filter((x): x is number => x !== null);
      const size: PollSize = {
        rows, table, sourceBytes, masonBytes, firstSyncSeconds, intervalSeconds: o.pollSeconds, polls: withMason,
        betweenMs: { median: med(between), min: round(Math.min(...between), 0), max: round(Math.max(...between), 0) },
        scanMs: { median: med(polls.map((p) => p.scanMs)) }, statementsMs: { median: med(polls.map((p) => p.statementsMs)) },
        masonMs: masonMs.length ? { median: med(masonMs) } : null, lag: lag.stats, unseen: lag.unseen, quiet,
      };
      ctx.f.poll.sizes.push(size);
      writeResult(o.out, ctx.f);
      log(`  ${polls.length} polls: ${msText(size.betweenMs.median)} apart (median), the scan ${msText(size.scanMs.median)} on the source, every statement ${msText(size.statementsMs.median)}, ` +
        `Mason's poll ${size.masonMs === null ? "?" : msText(size.masonMs.median)}; lag ${statsText(lag.stats)}`);
    } finally { await retire(mason, ctx.cluster, log); }
  }
}

function readLog(file: string): string {
  // the cluster's log belongs to its owner; as root it is read as root
  return fs.readFileSync(file, "utf8");
}

/** Mason's `polled` events of `table` from `mason logs --events --scheduled --json`: when each ended, and its time */
export function masonPolls(out: { status: number | null; stdout: string; stderr: string }, table: string): Array<{ endMs: number; tookMs: number }> {
  if (out.status !== 0) throw new Error(`mason logs --events failed (exit ${out.status}): ${(out.stdout || out.stderr).slice(0, 1000)}`);
  const j = JSON.parse(out.stdout) as { events?: Array<{ kind?: string; table?: string | null; at?: string; tookMs?: number | null }> };
  return (j.events ?? []).filter((e) => e.kind === "polled" && (e.table === `public.${table}` || e.table === table) && typeof e.tookMs === "number" && typeof e.at === "string")
    .map((e) => ({ endMs: Date.parse(e.at!), tookMs: e.tookMs! }));
}

// --------------------------------------------------------------------------------------------- the run

async function makeTables(ctx: Ctx): Promise<{ big: string | null; firstSync: { table: string; rows: number } | null }> {
  const { o, log } = ctx;
  const make = async (name: string, rows: number): Promise<boolean> => {
    const need = rows * (SOURCE_BYTES_PER_ROW + MASON_BYTES_PER_ROW) * 1.25;
    const free = Math.min(freeBytes(path.dirname(ctx.cluster.data)), freeBytes(o.work));
    if (free - need < o.reserveGb * 2 ** 30) {
      const why = `${name} (${rows.toLocaleString("en-US")} rows, about ${(need / 2 ** 30).toFixed(1)} GiB with Mason's) would leave less than --reserve-gb ${o.reserveGb} GiB free (${(free / 2 ** 30).toFixed(1)} GiB free)`;
      ctx.f.skipped.push(why); log(`skipped: ${why}`);
      return false;
    }
    const t = now();
    log(`making ${name}: ${rows.toLocaleString("en-US")} rows…`);
    for (const s of tableSql(name, rows)) await sql(ctx.cluster.url, s);
    const bytes = Number((await sql<{ b: string }>(ctx.cluster.url, `SELECT pg_total_relation_size('public.${name}')::text AS b`))[0]!.b);
    ctx.f.tables.push({ table: name, rows, sourceBytes: bytes, madeSeconds: round((now() - t) / 1000, 0) });
    log(`  ${(bytes / 2 ** 30).toFixed(2)} GiB on the source, in ${((now() - t) / 1000).toFixed(0)} s`);
    return true;
  };
  await make("events", 0);
  const sizes = [...new Set([...(o.parts.has("poll") || o.parts.has("first-sync") ? o.sizes : []), ...(o.parts.has("lag") ? [o.bigRows] : [])])].sort((a, b) => a - b);
  for (const rows of sizes) if (await make(tableName(rows), rows)) ctx.madeTables.set(rows, tableName(rows));
  const big = ctx.madeTables.get(o.bigRows) ?? null;
  const largest = [...ctx.madeTables.entries()].filter(([r]) => o.sizes.includes(r)).sort((a, b) => b[0] - a[0])[0];
  return { big, firstSync: largest === undefined ? null : { table: largest[1], rows: largest[0] } };
}

export async function mainLatency(argv: string[]): Promise<number> {
  const o = parseLatencyArgs(argv);
  const log = (l: string): void => { process.stdout.write(`${new Date().toISOString().slice(11, 19)} ${l}\n`); };
  fs.mkdirSync(o.work, { recursive: true });
  KEEP_LOGS.dir = `${o.out}.logs`;
  const cpus = os.cpus();
  const f: LatencyFixture = {
    mode: "latency", version: 1, date: new Date().toISOString().slice(0, 10), label: o.label, disk: o.disk, script: `node scripts/bench-replica.ts --latency ${argv.map((a) => /^[\w./:,=-]+$/.test(a) ? a : JSON.stringify(a)).join(" ")}`,
    machine: { cpus: cpus.length, cpuModel: cpus[0]?.model ?? "unknown", memoryGiB: round(os.totalmem() / 2 ** 30, 1), kernel: os.release(), arch: os.arch() },
    postgres: { version: "", settings: {} }, mason: { commit: commit(), engineMemory: `${Math.floor(o.memoryBytes / 2 / 2 ** 20)}MiB`, node: process.version },
    probeMs: o.probeMs, tables: [], lag: [], backlog: null, firstSync: null, poll: null, skipped: [],
  };
  // a signal (Ctrl-C, a timeout) ends the run's waits and cleans up as the end does: every Mason retired, the cluster
  // stopped and removed. Ctrl-C reaches the load process and Mason too, so either may be gone by then
  let cluster: Cluster | null = null;
  let cleaned: Promise<void> | null = null;
  const cleanup = (): Promise<void> => cleaned ??= (async () => {
    if (cluster === null) return;
    const c = cluster;
    for (const m of [...LIVE]) await retire(m, c, log).catch((e: Error) => log(`  retiring Mason ${m.name}: ${e.message}`));
    stopCluster(c, log);
  })();
  const onSignal = (sig: NodeJS.Signals): void => {
    log(`${sig}: cleaning up…`);
    endRun(new Interrupted(sig));
    cleanup().then(() => process.exit(sig === "SIGINT" ? 130 : 143), (e: Error) => { log(`cleaning up: ${e.message}`); process.exit(1); });
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    cluster = await startCluster(o, log);
    const v = await sql<{ v: string }>(cluster.url, "SELECT version() AS v");
    f.postgres.version = v[0]!.v;
    // as SHOW says them (2GB), never pg_settings' number of its unit (262144 of 8kB)
    const s = await sql<{ name: string; value: string }>(cluster.url, "SELECT name, current_setting(name) AS value FROM pg_settings WHERE name IN ('shared_buffers','effective_cache_size','work_mem','maintenance_work_mem','max_wal_size','wal_level','synchronous_commit','max_connections','random_page_cost') ORDER BY name");
    for (const x of s) f.postgres.settings[x.name] = x.value;
    const ctx: Ctx = { o, cluster, f, log, nextTx: 1, madeTables: new Map() };
    const { big, firstSync } = await makeTables(ctx);
    writeResult(o.out, f);
    if (o.parts.has("lag") || o.parts.has("backlog") || o.parts.has("first-sync")) {
      const tables = [`  events: {}`, ...(big !== null && o.parts.has("lag") ? [`  ${big}: {}`] : [])].join("\n");
      const mason = await masonProject(o, cluster, "stream", `kind: postgres\nurl: \${DATABASE_URL}\nsync: replication\ntables:\n${tables}\n`, log);
      log("Mason (sync: replication): its first sync…");
      await mason.start();
      await mason.ready();
      if (o.parts.has("lag")) await lagPart(ctx, mason, big);
      if (o.parts.has("backlog")) await backlogPart(ctx, mason);
      if (o.parts.has("first-sync")) {
        if (firstSync === null) f.skipped.push("first-sync: no table of --sizes was made");
        else await firstSyncPart(ctx, mason, firstSync.table, firstSync.rows);
      }
      await retire(mason, cluster, log);
    }
    if (o.parts.has("poll")) await pollPart(ctx);
    writeResult(o.out, f);
    log(`wrote ${o.out}`);
    return 0;
  } catch (e) {
    // the run's flow ended by its end: a signal's (the handler exits once the cleanup is done), or a load's death
    const why = ABORT.signal.aborted ? ABORT.signal.reason as Error : null;
    if (why instanceof Interrupted) { await cleanup(); return await new Promise<number>(() => undefined); }
    throw why ?? e;
  } finally {
    await cleanup();
    if (!(ABORT.signal.reason instanceof Interrupted)) { process.off("SIGINT", onSignal); process.off("SIGTERM", onSignal); }
  }
}

if (process.argv[2] === "--load-worker") {
  // the run that started it is gone: nothing will ask for its result
  process.on("disconnect", () => process.exit(1));
  process.once("message", (cfg: LoadConfig) => {
    loadWorker(cfg).then((result) => { process.send!({ kind: "result", result } satisfies FromLoad, () => process.exit(0)); },
      (e: unknown) => { process.stderr.write(`bench load process: ${(e as Error).stack ?? String(e)}\n`); process.exit(1); });
  });
} else if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === SCRIPT) {
  mainLatency(process.argv.slice(2)).then((code) => { process.exitCode = code; }, (e: unknown) => {
    process.stderr.write(`bench-replica --latency: ${e instanceof Usage ? e.message : (e as Error).stack ?? String(e)}\n`);
    process.exitCode = e instanceof Usage ? 2 : 1;
  });
}
