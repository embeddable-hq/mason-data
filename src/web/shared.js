/**
 * WHAT EVERY PAGE OF THE WEB UI SHARES (src/web/app.js is the shell; each page is a module of src/web/pages/): the
 * helpers that say a value as the commands say it, a Failure as the CLI renders it, and the one way a page asks the
 * run (`createAsk`). DOM-free, so tests/web-page.test.ts runs them under node.
 */

// the nav's icons: Lucide's, vendored whole, one module per icon, each its SVG as a string (src/web/vendor/README.md)
import layoutDashboard from "./vendor/lucide-1.56.0/layout-dashboard.mjs";
import tableIcon from "./vendor/lucide-1.56.0/table.mjs";
import usersIcon from "./vendor/lucide-1.56.0/users.mjs";
import squareTerminal from "./vendor/lucide-1.56.0/square-terminal.mjs";
import chartColumn from "./vendor/lucide-1.56.0/chart-column.mjs";
import logsIcon from "./vendor/lucide-1.56.0/logs.mjs";
import menuIcon from "./vendor/lucide-1.56.0/menu.mjs";
import xIcon from "./vendor/lucide-1.56.0/x.mjs";
import linkIcon from "./vendor/lucide-1.56.0/link.mjs";
import panelTop from "./vendor/lucide-1.56.0/panel-top.mjs";
import circleUser from "./vendor/lucide-1.56.0/circle-user.mjs";
import paletteIcon from "./vendor/lucide-1.56.0/palette.mjs";

/** The icons the page draws, by Lucide's name: each an inline SVG in `currentColor` (its size and stroke the stylesheet's). */
export const ICONS = { "layout-dashboard": layoutDashboard, table: tableIcon, users: usersIcon, "square-terminal": squareTerminal,
  "chart-column": chartColumn, logs: logsIcon, menu: menuIcon, x: xIcon, link: linkIcon, "panel-top": panelTop,
  "circle-user": circleUser, palette: paletteIcon };

/** An icon, inline and decorative (the label beside it, or its control's own label, is what a reader hears):
 *  `icon("table")`. A name it does not know is no icon. */
export const icon = (name, cls = "") => Object.hasOwn(ICONS, name)
  ? `<span class="icon${cls ? ` ${cls}` : ""}" aria-hidden="true">${ICONS[name].trim()}</span>` : "";

/** A value as HTML text: every character that means something in HTML escaped. */
export const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

/**
 * THE TIME RANGES the Observability pages share (`?range=` of their hash; the last 15 minutes unless it says): each its label, the
 * age every endpoint's `since` takes (src/cli/request-filter.ts `timeOf`), and the usage samples' step — a minute a
 * point for the hour, an hour for the day, six for the week (60, 24 and 28 points: a chart readable at each).
 * EVERY RANGE IS LIVE: each is "up to now", so each follows what happens, read again by itself (the owner, 2026-11-13:
 * a range read once and held still, with Refresh, read as stale). `everyMs` is how often its reads are asked at most
 * often: a longer range's reads scan more of the logs, and what they show moves less in a few seconds.
 */
export const RANGES = {
  now: { label: "Last 15 mins", span: "the last 15 minutes", since: "15m", stepSeconds: 60, days: 0, everyMs: 0 },
  "1h": { label: "Last hour", span: "the last hour", since: "1h", stepSeconds: 60, days: 0, everyMs: 0 },
  "24h": { label: "24 hours", span: "the last 24 hours", since: "24h", stepSeconds: 3600, days: 1, everyMs: 30_000 },
  "7d": { label: "7 days", span: "the last 7 days", since: "7d", stepSeconds: 21_600, days: 7, everyMs: 60_000 },
  // past the week, offered only where the run keeps that much (`rangeOffered`): a day a point, 30 and 90 of them
  "30d": { label: "30 days", span: "the last 30 days", since: "30d", stepSeconds: 86_400, days: 30, longer: true, everyMs: 60_000 },
  "90d": { label: "90 days", span: "the last 90 days", since: "90d", stepSeconds: 86_400, days: 90, longer: true, everyMs: 60_000 },
};
/** How often a range is read again, in words: the Live mark's title. */
export const liveTitle = (range) => {
  const ms = RANGES[rangeOf(range)].everyMs;
  return ms === 0 ? "Updates every few seconds" : ms === 60_000 ? "Updates every minute" : `Updates every ${ms / 1000} seconds`;
};

/**
 * WHETHER A RANGE CAN BE CHOSEN, by the days the run keeps (`/api/state` `engine.keptDays`, MASON_HISTORY_DAYS):
 * the hour, the day and the week always (a log that keeps fewer says so where it shows them); a longer one only when
 * the run keeps at least its days — else it is shown disabled, with why and the setting that keeps it (`why`). A run
 * that has not said how long it keeps (`keptDays` undefined) offers no longer one: never a range it could not tell.
 */
export function rangeOffered(key, keptDays) {
  const r = RANGES[key];
  if (!r.longer) return { offered: true, shown: true };
  if (typeof keptDays !== "number") return { offered: false, shown: false };
  if (keptDays >= r.days) return { offered: true, shown: true };
  return { offered: false, shown: true, why: `Mason keeps ${keptDays} day${keptDays === 1 ? "" : "s"} of history. Set MASON_HISTORY_DAYS=${r.days} to keep ${r.days}.` };
}
export const DEFAULT_RANGE = "now";
/** Whether a range is the last 15 minutes, the default: the one that also says what is happening this moment (Usage's
 *  Connected now and Running now). */
export const isNow = (range) => rangeOf(range) === DEFAULT_RANGE;
/** How often a read of a range is asked: `everyMs`, or the range's own `everyMs` where that is longer. */
export const rangeEvery = (range, everyMs) => Math.max(everyMs, RANGES[rangeOf(range)].everyMs);
/** A range's key as the hash gave it: one of RANGES, else the default. */
export const rangeOf = (text) => Object.hasOwn(RANGES, String(text ?? "")) ? String(text) : DEFAULT_RANGE;
/** The usage samples of a range, its step a point (src/cli/run-server.ts `usage`): Usage's read, and the Overview's
 *  sparklines (the 24 hours', by name). */
export const usagePath = (range = DEFAULT_RANGE) => { const r = RANGES[rangeOf(range)]; return `api/usage?since=${r.since}&step=${r.stepSeconds}`; };

/** How often the shown page is asked while the tab is seen (src/web/app.js polls; a page's every-poll reads use it). */
export const POLL_MS = 2000;

/** A statement as a cell: one line, truncated by the page's stylesheet as well, the whole of it (up to TITLE_MAX) its title. */
export const statementCell = (query) => query === "" ? `<span class="dim">(no statement)</span>` : `<code class="stmt" title="${esc(clip(query, TITLE_MAX))}">${esc(oneLine(query))}</code>`;

/** A count as the commands print it: `1,234`. */
export const n = (x) => x.toLocaleString("en-US");
/** A text's first line, trimmed: a reason's headline (its further lines are its detail). */
export const firstLine = (s) => s.split("\n")[0].trim();
/** Something to type, as the CLI colours it. */
export const code = (s) => `<code>${esc(s)}</code>`;
/** Rows of facts, `[label, value]` each, as `mason status` lists its rows. */
export const rowsHtml = (rows) => `<dl class="facts">${rows.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>`;

/** A span of seconds as a person reads it: `45 s`, `12 min`, `2 h 5 min` (src/cli/readiness.ts `duration`, held equal by the tests). */
export function duration(seconds) {
  const s = Math.max(1, Math.round(seconds));
  if (s < 90) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 90 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

/** A duration in milliseconds as a person reads it: `512 ms`, `13.7 s`, `2 min 5 s`, `1 h 4 min` (src/cli/readiness.ts
 *  `msText`, held equal by the tests): a sync's time, an interval, an age on the page. A statement's is `statementMsText`. */
export function msText(ms) {
  const v = Math.max(0, ms);
  if (Math.round(v) < 1000) return `${Math.round(v)} ms`;
  const tenths = Math.round(v / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)} s`;
  const s = Math.round(v / 1000);
  if (s < 3600) return `${Math.floor(s / 60)} min${s % 60 ? ` ${s % 60} s` : ""}`;
  const m = Math.round(s / 60);
  return `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
}

/** A statement's time (its duration, a percentile of them): whole milliseconds with thousands separators, `19,800 ms`,
 *  `810 ms` (src/lib/table-sync.ts `statementMsText`, held equal by the tests), so a column of them compares at a glance. */
export const statementMsText = (ms) => `${n(Math.round(Math.max(0, ms)))} ms`;

/** A span of seconds as the stream's lines say it: `0.3 s` under ten seconds, then `duration` (src/cli/commands.ts `spanText`). */
export const spanText = (seconds) => seconds < 10 ? `${Math.max(0, seconds).toFixed(1)} s` : duration(seconds);

/** A file's size as mason status and mason usage say it (src/cli/commands.ts `fileSize`). */
export const fileSize = (b) => b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GiB` : b >= 1024 ** 2 ? `${(b / 1024 ** 2).toFixed(1)} MiB` : `${(b / 1024).toFixed(1)} KiB`;

/** Bytes as mason status's queries say them: B under a KiB, then `fileSize` (src/cli/commands.ts `bytesText`). */
export const bytesText = (b) => b < 1024 ? `${n(b)} B` : fileSize(b);

/** An ISO time (as `toISOString` writes it) in UTC, to its first `length` characters, the T a space. */
const utcCut = (length) => (iso) => iso.slice(0, length).replace("T", " ");
/** An ISO time as the commands' lines print it: `2026-10-27 09:04:00` (UTC). */
export const utcText = utcCut(19);
/** The same to the millisecond: `2026-10-27 09:04:05.123` (UTC) — a statement's start and end, where a second is too
 *  coarse to tell two apart or read how long one took. */
export const utcMsText = utcCut(23);
/** The same to the minute, as the commands' lists print it: `2026-10-27 09:04` (UTC). */
export const utcMinute = utcCut(16);

/** A statement on one line, as mason logs says it (src/cli/commands.ts `oneLine`): whitespace collapsed, cut with an ellipsis. */
export const oneLine = (sql, max = 120) => {
  const line = String(sql ?? "").replace(/\s+/g, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 1)}…`;
};
/** How a statement's client is said (src/cli/commands.ts `runningLine`, `requestLine`): its application_name, else the note. */
export const clientText = (applicationName) => applicationName || "(no application_name)";

/** A sync event's cells as `mason logs --events` and mason status's `Sync errors` say them (src/cli/commands.ts
 *  `eventLine`): when, kind, table, the reason's first line. */
export const eventCells = (e) => ({ time: utcText(e.at), kind: e.kind, table: e.table ?? MASON_TABLE, message: firstLine(e.message) });
/** What an event of no one table says where a table's name goes (the database out of reach, the stream as a whole, a
 *  restart), as `mason logs --events` says it (src/cli/commands.ts `MASON_TABLE`, held equal by the tests); the Sync
 *  events' Table filter offers them as "Mason events". */
export const MASON_TABLE = "Mason";

/**
 * AN ENTRY OF THE UNSUPPORTED SQL (`/api/unsupported`'s `unsupported[]`: { gap, title, runs, users, clients, last,
 * example }) in mason status's three lines (src/cli/commands.ts `unsupportedLines`, held equal by the tests): what they
 * used (the entry's title), how many statements and who sent them; when the latest was and it on one line (`example`,
 * cut as the CLI cuts it); and `how`, where the way out is (the page cannot link into the repository: it names it). The
 * entry's id (`gap`) is only the title's text, never in a line.
 */
export function unsupportedEntry(g) {
  const who = [...(g.users.length ? [`as ${g.users.join(", ")}`] : []), ...(g.clients.length ? [`from ${g.clients.join(", ")}`] : [])];
  const title = g.title ?? "SQL this Mason no longer lists";
  return { headline: `${title}: ${n(g.runs)} statement${g.runs === 1 ? "" : "s"}${who.length ? ` ${who.join(" ")}` : ""}`,
    last: `last ${utcMinute(g.last)}`, how: `How to rewrite it: see docs/SQL-SUPPORT.md › ${title}`, id: g.gap, example: oneLine(g.example, 100) };
}

/** A share (0 to 1) as the commands print it beside a bar: whole percent, rounded down (`12%`). */
export const percent = (share) => `${Math.floor(Math.max(0, Math.min(1, share)) * 100)}%`;

/** The time a copy has left, as the commands print it: `~12 min left`; "" when nothing is measured yet. */
export const leftText = (secondsLeft) => secondsLeft === null || secondsLeft === undefined ? "" : `~${duration(secondsLeft)} left`;

/** A sync's updated count as a person reads it: `~64,383 updated` from a poll (`by` "poll"), whose count may include rows
 *  it read again, and `200 updated` when it is exact; a poll's 0 is exact (src/lib/table-sync.ts `updatedCountText`, the one
 *  rule, held equal by the tests; issue 1040). */
export const updatedCountText = (updated, by) => `${by === "poll" && updated > 0 ? "~" : ""}${n(updated)} updated`;

/** `1,000 added, 200 updated, 4 deleted`: a table's counts as the stream's lines say them, a TRUNCATE's after them when
 *  there was one (src/duck/stream.ts `countsText`, held equal by the tests). */
export function countsText(c) {
  return `${n(c.inserts)} added, ${updatedCountText(c.updates, "exact")}, ${n(c.deletes)} deleted${c.truncates > 0 ? `, emptied ${n(c.truncates)} time${c.truncates === 1 ? "" : "s"} by a TRUNCATE` : ""}`;
}

/**
 * THE WAL THE SLOT HOLDS ON THE DATABASE, in a line (src/cli/commands.ts `slotText`, held equal by the tests): how much,
 * Postgres's status of it, the cap — or that nothing caps it — and a slot Postgres invalidated. `w` is `stream.slotWal`:
 * { walHeldBytes, walStatus, safeWalSizeBytes, at } or { error }; `since(iso)` is its age in seconds.
 */
export function slotText(w, since) {
  if ("error" in w) return `the WAL it holds could not be read: ${w.error.split("\n")[0]}`;
  const read = `(read ${spanText(since(w.at))} ago)`;
  if (w.walStatus === "lost") return `lost: Postgres invalidated it (it held more WAL than max_slot_wal_keep_size), so Mason makes it again and catches the synced tables up by one poll ${read}`;
  const cap = w.safeWalSizeBytes === null
    ? "max_slot_wal_keep_size is unset, so nothing caps it: while nothing reads the slot it holds WAL for ever, until the database's disk fills (set max_slot_wal_keep_size on the database)"
    : w.safeWalSizeBytes <= 0 ? "past max_slot_wal_keep_size: Postgres invalidates it at its next checkpoint, and Mason makes it again"
    : `${fileSize(w.safeWalSizeBytes)} more before Postgres invalidates it (max_slot_wal_keep_size)`;
  return `holds ${fileSize(w.walHeldBytes)} of the database's WAL${w.walStatus === null ? "" : ` (${w.walStatus})`} · ${cap} ${read}`;
}

/** Whether the slot's line is a warning: the WAL could not be read, Postgres invalidated it, it is past its cap or nothing caps it. */
export const slotWarns = (w) => "error" in w || w.walStatus === "lost" || w.walStatus === "unreserved" || w.safeWalSizeBytes === null || w.safeWalSizeBytes <= 0;

/** A time as `mason status` says how long ago (src/cli/commands.ts `ago`). */
export function agoText(iso, now = Date.now()) {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  return s < 90 ? `${s}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
}

/**
 * WHERE THE STREAM IS, as `mason status` says it (src/cli/commands.ts `streamLines`, held equal by the tests): `head`
 * the stream's own rows (not running and why, its position against the database's, the last change), `tables` a row
 * per added table — streamed, being caught up, not streamed yet or left out, and why. `st` is `/api/state` `stream`.
 */
export function streamRows(st, now = Date.now()) {
  const head = [], tables = [];
  const since = (iso) => (now - Date.parse(iso)) / 1000;
  if (!st.running) {
    head.push(["stream", st.failure === null ? "not running yet: it starts once the slot is made"
      : `not running: ${st.failure.error.split("\n")[0]} · it starts again in ${spanText(Math.max(0, -since(st.failure.retryAt)))}`]);
  }
  const db = "lsn" in st.database
    ? `the database is at ${st.database.lsn}: ${n(st.lag.bytes ?? 0)} bytes behind (read ${spanText(since(st.database.at))} ago)`
    : `the database's position could not be read: ${st.database.error.split("\n")[0]}`;
  head.push(["position", `${st.position} · ${db}`]);
  head.push(["slot", slotText(st.slotWal, since)]);
  head.push(["last change", st.lastBatch === null ? "none applied this run"
    : `committed ${spanText(since(st.lastBatch.committedAt))} ago, applied ${spanText((Date.parse(st.lastBatch.appliedAt) - Date.parse(st.lastBatch.committedAt)) / 1000)} after its commit`]);
  const total = (t) => t.applied.inserts + t.applied.updates + t.applied.deletes + t.applied.truncates;
  for (const t of st.tables) {
    const counts = ` · ${countsText(t.applied)} this run`;
    const c = t.catchUp;
    tables.push([t.table, t.state === "streamed" ? `streamed${counts}`
      : t.state === "catching-up" && c !== undefined
        ? `getting the changes made ${c.from ? `since ${utcMinute(c.from)} UTC` : t.why?.replace(/^caught up by one poll /, "") ?? ""}: ` +
          `${c.phase === "waits" ? c.waits ?? "waiting for the transactions that write it to end" : c.phase === "queued" ? (c.retryAt ? `its last catch-up failed, tried again after ${c.retryAt.slice(11, 16)} UTC (Sync events says why)` : "waiting its turn") : c.phase === "polling" ? "reading the changes" : "applying the changes"}` +
          `${c.startedAt ? `, for ${spanText(since(c.startedAt))}` : ""} · the stream holds ${n(c.held)} change${c.held === 1 ? "" : "s"} of it meanwhile${total(t) ? counts : ""}`
      : t.state === "compacting" ? `being compacted: ${n(t.compacting?.held ?? 0)} change${t.compacting?.held === 1 ? "" : "s"} kept aside, applied when it ends${counts}`
      : t.state === "left-out" ? `left out: ${t.why ?? ""}`
      : `not streamed yet: ${t.why ?? ""}${total(t) ? counts : ""}`]);
  }
  return { head, tables };
}

/** A table as the commands name it: `orders` in public, else `schema.table` (src/cli/sources.ts `entryName`). */
export const entryName = (table) => table.startsWith("public.") ? table.slice("public.".length) : table;

/**
 * A FAILURE AS THE CLI SAYS IT (src/cli/command.ts `failureText`): what is wrong after a ✗, then `why` and `fix` as
 * rows, then Next: each command and what it does. `f` is the server's `failure` ({ code, message, why?, fix?, next }).
 */
export function renderFailure(f) {
  const rows = [...(f.why ? [["why", f.why]] : []), ...(f.fix ? [["fix", f.fix]] : [])];
  const next = f.next ?? [];
  return `<div class="failure" role="alert"><p class="message"><span class="mark" aria-hidden="true">✗</span> ${esc(f.message)}</p>` +
    (rows.length ? `<dl>${rows.map(([k, v]) => `<dt>${k}</dt><dd>${esc(v)}</dd>`).join("")}</dl>` : "") +
    (next.length ? `<p class="next-head">Next:</p><ul class="next">${next.map((s) => `<li>${code(s.command)}${s.what ? ` <span>${esc(s.what)}</span>` : ""}</li>`).join("")}</ul>` : "") +
    "</div>";
}

/**
 * WHY A REQUEST TO THE RUN FAILED, as a Failure: the server's own `failure` when it sent one; else what the status
 * means here — 403, a cookie this run does not take (the run started again, with a new token); no answer at all, the
 * run stopped. `status` null: fetch itself failed, `text` its error.
 */
/** The message of a page whose cookie is an earlier run's (`failureOf`, read by `overTunnel`). */
const STALE_PAGE = "This page is from an earlier run of Mason";

export function failureOf(status, text) {
  if (status !== null) {
    let body = null;
    // the guard answers its refusals as plain text, not JSON: read as text below
    try { body = JSON.parse(text); } catch { body = null; }
    if (body && typeof body.failure === "object" && body.failure !== null) return body.failure;
    if (status === 403 || status === 421) {
      return { code: "refused", message: STALE_PAGE, why: text.trim() || `HTTP ${status}`,
        fix: "Mason was restarted after you opened this page, and each run has its own token. Run mason ui in the project's folder to open the page again.",
        next: [{ command: "mason ui", what: "opens this page for the Mason that is running" }] };
    }
    return { code: "failed", message: (body && typeof body.error === "string" ? body.error : text.trim()) || `HTTP ${status}`, next: [{ command: "mason logs", what: "shows Mason's log: what it was doing" }] };
  }
  return { code: "unreachable", message: "Mason is not answering at this address", why: `Mason stopped, or it now runs on another port (${text})`,
    fix: "Run mason start in the project's folder, then mason ui to open this page again. Each run has its own address and token.",
    next: [{ command: "mason status", what: "says whether Mason runs, and why it stopped" }, { command: "mason start", what: "starts it" }, { command: "mason ui", what: "opens this page for the Mason that is running" }] };
}

/**
 * A FAILURE AS IT IS ON A SERVER'S PAGE (`/api/state` `served`: read through `mason ui --ssh`): the two the page words
 * itself name the commands of a run on this machine, and here what stopped answering is the tunnel, opened from the
 * person's own machine. Every other failure is the run's, and stands.
 */
export function overTunnel(f) {
  if (f.code !== "unreachable" && f.message !== STALE_PAGE) return f;
  return { code: f.code, message: "The tunnel to this server has closed", why: f.why,
    fix: "Run mason ui --ssh <user@server> on your own machine to open this page again. Each tunnel has its own address.",
    next: [{ command: "mason ui --ssh <user@server>", what: "opens this page through a new tunnel" }] };
}

/** A part of a page written from one read: its body rendered, its Failure said where it shows when `says` (not the
 *  page's first read's: that is the banner), or that it is being asked. `before`: the path this part showed last (a filter
 *  or a page of results just changed it). While the new path is unread, what that one read stays, greyed and busy
 *  (`reading`), never a blank part that moves the page. */
export function readPart(ctx, path, render, says, before = null) {
  const r = ctx.read(path);
  if (r === undefined) {
    const b = before === null || before === path ? undefined : ctx.read(before);
    return b?.body === undefined ? `<p class="dim">Asking Mason…</p>` : reading(render(b.body));
  }
  return (r.failure && says ? renderFailure(r.failure) : "") + (r.body === undefined ? "" : render(r.body));
}

/** What a list showed, kept while the next one is read (a new filter, an older page): greyed and `aria-busy`, so it reads
 *  as being replaced, and no row moves until the answer comes. */
export const reading = (html) => `<div class="reading" aria-busy="true">${html}</div>`;

/**
 * WHAT A PAGE SHOWS WHILE ITS POLL FAILS (issue 886): the last body it read stays, greyed, and says when it was read
 * and why it is not newer — "As of 14:02 UTC. Mason can't be reached." — so it never reads as current; with nothing
 * read yet, "Unknown" and the same reason. `failure` is the read's (`unreachable`: nothing answered, the run or the
 * tunnel gone); `at` when the last read that answered was asked. The time as the page's lists print it (UTC, to the minute).
 */
export const staleWhy = (failure) => failure?.code === "unreachable" ? "Mason can't be reached." : "The latest read failed.";
export const staleText = (at, failure) => `As of ${utcMinute(at.toISOString()).slice(11)} UTC. ${staleWhy(failure)}`;

/** The longest one request to the run may take, its answer whole, in ms: past it the request is aborted and said as its
 *  failure, so a button never stays busy for ever (issue 1033). A catalog read the run is still making answers well
 *  within it (src/cli/source-catalog.ts ACT_WAIT_MS: 20 s), and a cloud tunnel opens within 30 s. */
export const ASK_MS = 60_000;

/**
 * WORK UNDER A DEADLINE: `work(signal)` raced against `ms`. Past it the signal aborts, and the answer is `late()`,
 * whatever the work does after. The timer is cleared either way. `createAsk` and a host's read (`readHost`) both use it.
 */
export async function withDeadline(work, ms, late, timers = globalThis) {
  const ctl = typeof AbortController === "function" ? new AbortController() : null;
  let timer;
  const over = new Promise((resolve) => { timer = timers.setTimeout(() => { ctl?.abort(); resolve(late()); }, ms); });
  try { return await Promise.race([work(ctl?.signal), over]); }
  finally { timers.clearTimeout(timer); }
}

/** A request the run did not answer within the deadline (`ASK_MS`), as a Failure. */
export const timedOut = (ms) => ({ code: "timeout", message: `Mason did not answer within ${ms / 1000} s`,
  why: "It may still be busy with it, or the connection to it was lost.", fix: "Wait a moment, then try again. The page shows what has changed.",
  next: [{ command: "mason status", what: "says whether Mason runs, and what it is doing" }, { command: "mason logs", what: "shows Mason's log: what it was doing" }] });

/**
 * One request to the run over `fetchFn`: `{ body }`, its JSON, or `{ failure }` when it was refused, nothing answered,
 * the answer was cut off, or it took longer than `deadlineMs`. It never throws, so whatever asked always paints again.
 */
export function createAsk(fetchFn, { deadlineMs = ASK_MS, timers = globalThis } = {}) {
  // one try, its answer read whole within the deadline: { res, text } or { failure }
  const once = (path, init) => withDeadline(async (signal) => {
    let res;
    try { res = await fetchFn(path, { credentials: "same-origin", ...init, ...(signal ? { signal } : {}) }); }
    catch (e) { return { failure: failureOf(null, e?.message ?? String(e)) }; }
    // the connection cut while the answer was read: nothing whole came back
    try { return { res, text: await res.text() }; }
    catch (e) { return { failure: { ...failureOf(null, e?.message ?? String(e)), message: "Mason's answer was cut off" } }; }
  }, deadlineMs, () => ({ failure: timedOut(deadlineMs) }), timers);
  return async (path, init) => {
    let got;
    // AN ACT ON THE DATABASE'S TABLES WHOSE READ STILL RUNS (a Columns or Sync choice, an add, a remove over a large
    // catalog: the run's 503 says `catalogRead`): asked again carrying that read's number, so it waits on the same read
    // and never begins another (src/cli/source-catalog.ts); a quarter of an hour at most, as the run's own guard
    for (let read = null, tries = 0; ; tries++) {
      const asked = read === null ? init : { ...init, headers: { ...init?.headers, [CATALOG_READ_HEADER]: String(read) } };
      got = await once(path, asked);
      if ("failure" in got) return got;
      const running = got.res.status === 503 && tries < 45 ? runningRead(got.text) : null;
      if (running === null) break;
      read = running;
    }
    const { res, text } = got;
    if (!res.ok) return { failure: failureOf(res.status, text) };
    try { return { body: JSON.parse(text) }; }
    catch (e) { return { failure: { code: "failed", message: `the run's answer to ${path} is not JSON: ${e.message}` } }; }
  };
}

/** The header an act's request carries its read's number in (src/cli/source-catalog.ts CATALOG_READ_HEADER). */
export const CATALOG_READ_HEADER = "x-mason-catalog-read";

/** The number of a read of the database's tables that still runs, as a run's 503 says it (`catalogRead`), else null —
 *  an answer that is not JSON is no such answer. */
function runningRead(text) {
  let body;
  try { body = JSON.parse(text); } catch { return null; }
  return Number.isInteger(body?.catalogRead) && body.catalogRead > 0 ? body.catalogRead : null;
}

/** A request's init carrying JSON: `json("POST", { tables })`. */
export const json = (method, body) => ({ method, headers: { "Content-Type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

/** The last-updated line: how long ago the page last heard from the run (`Updated 3 s ago`), so a run that stopped
 *  answering is seen ageing. `now` is the page's clock. */
export const updatedText = (at, now = new Date()) => `Updated ${duration(Math.max(0, (now.getTime() - at.getTime()) / 1000))} ago`;

// ------------------------------------------------------------------ the components (src/web/app.css styles them; docs/WEB-UI.md "Presentation")
// Each returns HTML from values it escapes; a part that is already HTML (a chart's holder, a body) is said so by its name.

/** What a word of the commands' says about a state, as the dot's colour: ok, warn, bad or unknown. */
export function statusKind(word) {
  const w = String(word ?? "").toLowerCase();
  if (/^(ready|synced|done|copied|completed|ok|streamed|running|live|added)\b/.test(w)) return "ok";
  if (/^(failed|error|refused|lost|not running|stopped)\b/.test(w)) return "bad";
  if (/^(under way|syncing|behind|copying|waiting|finishing sync|catching up|not streamed|not kept current|unsynced|cancelled|warning|left out|pending)\b/.test(w)) return "warn";
  return "unknown";
}

const KINDS = new Set(["ok", "warn", "bad", "unknown"]);
const kindOf = (k) => KINDS.has(k) ? k : "unknown";

/** A state as a small coloured dot and its word — never the colour alone: `status("ok", "Synced")`; the kind from the
 *  word when it is omitted (`status(undefined, "Failed")`). */
export const status = (kind, word) => `<span class="indicator ${kindOf(kind ?? statusKind(word))}"><span class="dot" aria-hidden="true"></span>${esc(word)}</span>`;

/** A small label: `badge("demo")`; `kind` one of accent, ok, warn, bad. */
export const badge = (text, kind = "") => `<span class="badge${kind ? ` ${esc(kind)}` : ""}">${esc(text)}</span>`;

/** A KPI card: its label small and muted, its value large, a sub-line, and a chart's holder (`spark(...)` of
 *  src/web/charts.js: HTML) under it; `kind` warn or bad colours the value of one to act on. With `href` (a hash of the
 *  page: `#observability/queries`) the whole card is a link into the view that lists what it counts (its arrow is the
 *  stylesheet's, so a reader of the text reads the card the same). */
export function card(label, value, sub = "", chartHtml = "", kind = "", href = "") {
  const tag = href ? "a" : "div";
  return `<${tag} class="card${kind === "warn" || kind === "bad" ? ` ${kind}` : ""}${href ? " link" : ""}"${href ? ` href="${esc(href)}"` : ""}>` +
    `<p class="card-label">${esc(label)}</p><p class="card-value">${esc(value)}</p>` +
    `${sub === "" ? "" : `<p class="card-sub">${esc(sub)}</p>`}${chartHtml}</${tag}>`;
}
/** The cards in a grid (each `card(...)`'s HTML), its class saying how many (`cards n6`), so the stylesheet lays every
 *  count out without a card alone on a row: six in one row or two of three, five as three over two. */
export const cards = (list) => list.length ? `<div class="cards n${list.length}">${list.join("")}</div>` : "";

/** HTML that is not a list (a list of lines, `ul`) in a hairline card that scrolls sideways where it must, never the page. */
export const panel = (html) => `<div class="panel">${html}</div>`;

/**
 * A LIST: a table of rows in its card, the one way every list on every page is written (issue 1049). `cls` is the
 * table's class, which the stylesheet's "Lists" names; `inner` is its thead and tbody. The card is as wide as its
 * column. The table is at least its least width (`--least`, set for the list's class in app.css, else its content's),
 * and where the card is narrower the list scrolls sideways inside it, never the page. A row's actions (`td.act`) stay
 * pinned at the card's right while it scrolls. tests/web-lists-layout.test.ts holds every list on every page to it.
 */
export const listTable = (cls, inner) => `<div class="list"><table class="${cls}">${inner}</table></div>`;

/** A button: `button("Sync", { sync: "public.orders" }, "primary")` → data-sync="public.orders"; `variant` primary,
 *  danger or "" (secondary), with " small" for a compact one in a row. `title`: its whole, where the stylesheet cuts it.
 *  `room`: its longest label (`ROOMS`), or the two labels it may say (`[idle, busy]`), each laid under it unseen so its
 *  width is the widest of them (app.css `button[data-room]`). `busy`: its request is in flight (`ctx.send`): disabled and
 *  `aria-busy`, its data kept so it is still the same control. `submit`: a form's submit button. */
export function button(label, data = {}, variant = "", { room = "", disabled = false, expanded = false, title = "", id = "", busy = false, submit = false } = {}) {
  const attrs = Object.entries(data).map(([k, v]) => ` data-${k.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}="${esc(v)}"`).join("");
  const rooms = (Array.isArray(room) ? room : [room]).filter((r) => r !== "");
  const roomAttrs = rooms.length === 0 ? "" : ` data-room="${esc(rooms[0])}"${rooms[1] !== undefined ? ` data-room2="${esc(rooms[1])}"` : ""}`;
  return `<button type="${submit ? "submit" : "button"}"${id ? ` id="${esc(id)}"` : ""}${variant ? ` class="${esc(variant)}"` : ""}${attrs}${roomAttrs}` +
    `${title ? ` title="${esc(title)}"` : ""}${expanded ? ` aria-expanded="true"` : ""}${busy ? ` aria-busy="true"` : ""}${disabled || busy ? " disabled" : ""}>${esc(label)}</button>`;
}

/**
 * A BUTTON THAT SENDS A CHANGE (`ctx.send` of src/web/app.js): its label, or while its request is in flight (`busy`) its
 * busy label (Remove → Removing…), disabled and `aria-busy`. Both labels are its rooms, so it is one width whichever it
 * says, by construction: its row and whatever is beside it never move.
 */
export const sendButton = (label, busyLabel, data, variant, { busy = false, ...o } = {}) =>
  button(busy ? busyLabel : label, data, variant, { ...o, busy, room: [label, busyLabel] });

/**
 * A REQUEST THAT FAILED, SAID BESIDE WHAT SENT IT: a popover (`pop`) anchored to that control's element (or its row's
 * actions), with the Failure as the run words it and Dismiss (`dismiss`: its data, the page's), which its X and Escape
 * press too. `lead` (HTML) says first what still stands, where the page must add it. It covers no other control and
 * pushes nothing down (`placePops`).
 */
export const failurePop = (anchor, failure, dismiss, lead = "") =>
  pop(anchor, `${lead}${renderFailure(failure)}<p class="pop-actions">${button("Dismiss", { ...dismiss, popClose: "" }, "small")}</p>`);

/**
 * A BUTTON WHOSE LABEL CHANGES KEEPS ITS WIDTH: `room` is its longest label (Sync → Syncing… → Synced ✓, Copy → Copied),
 * written as `data-room` and laid by the stylesheet as an invisible line of no height under the label
 * (`button[data-room]::after`), so the button is as wide as its widest word whichever it says — and its row and its
 * column never move when it changes. The rooms of the buttons whose label changes, by what they do (a user's Disable
 * becomes Enable once it is disabled: one room, the longer).
 */
export const ROOMS = { sync: "Syncing…", add: "Adding…", copy: "Press ⌘C", disable: "Disable", enabling: "Enabling…" };

/**
 * A POPOVER ANCHORED TO WHAT ASKED FOR IT — a confirm, a form, what an action answered — so nothing is inserted into a
 * table and no row below moves (docs/WEB-UI.md "Presentation"): written into its part AFTER the table (never a row of
 * it), `position: fixed` and placed by `placePops` beside its anchor (`anchor`: an element's id, a row's actions cell)
 * after each write, and again on a scroll or a resize. `kind`: `dialog` (a question or a form: Escape presses its
 * `data-pop-close` button) or `status` (an answer or a refusal: read out, and up until it is dismissed — its Dismiss,
 * Escape (the page's `dismiss`), or the next action's answer or question in its place). `label` names a dialog for a
 * screen reader. A popover that can be closed (it has a `data-pop-close` button) has an X at its top right too
 * (`POP_X`), which presses that button: the same close, whatever the popover. `orAnchor` is the id of the same control
 * written a second time, for when the stylesheet shows it there instead (a Tables column with no room, whose control is
 * in the row's note): the popover is placed beside whichever of the two is shown.
 */
export const pop = (anchor, html, { kind = "status", label = "", orAnchor = "" } = {}) =>
  `<div class="pop ${kind === "dialog" ? "ask" : "said"}" data-anchor="${esc(anchor)}" role="${kind === "dialog" ? "dialog" : "status"}"${label ? ` aria-label="${esc(label)}"` : ""}${orAnchor ? ` data-or-anchor="${esc(orAnchor)}"` : ""}>` +
  `${html.includes("data-pop-close") ? POP_X : ""}${html}</div>`;

/** A popover's anchor (`pop`): its `data-anchor`, or its `data-or-anchor` where the first is not shown (no box: the
 *  stylesheet hides it) and the second is. null when neither is in the document. */
function anchorOf(doc, el) {
  const first = doc.getElementById(el.dataset.anchor);
  const or = el.dataset.orAnchor ? doc.getElementById(el.dataset.orAnchor) : null;
  // a box the browser lays out has client rects; one `display: none` (or inside such) has none. A document that cannot
  // tell (a test's fake) keeps the first
  const shown = (e) => e !== null && (typeof e.getClientRects !== "function" || e.getClientRects().length > 0);
  return first !== null && (or === null || shown(first)) ? first : shown(or) ? or : first ?? or;
}

/** A popover's X (`pop`): its own Dismiss or Cancel pressed by the shell's click (`data-pop-x`, src/web/app.js), so it
 *  never has an action of its own to drift from that button's. Named Close for a screen reader; the icon says nothing. */
export const POP_X = `<button type="button" class="pop-x" data-pop-x aria-label="Close" title="Close">${icon("x")}</button>`;

/** An element's id for a row's actions cell (a popover's anchor): unique in the document, whatever the name holds. */
export const actId = (page, key) => `act-${page}-${key}`;

/**
 * EVERY POPOVER PLACED BESIDE ITS ANCHOR (the shell calls it after each write, a scroll and a resize): under the anchor,
 * its right edge on the anchor's — above it when there is no room below — and kept inside the window with a 16 px
 * gutter. `position: fixed`, so a card that scrolls sideways (`.panel`) never clips it. A popover whose anchor is not in
 * the document is hidden. Returns the popovers placed, for the shell to focus a new dialog's first button.
 */
export function placePops(doc, win) {
  const placed = [];
  if (typeof doc?.querySelectorAll !== "function") return placed;
  const gutter = 16, gap = 4;
  const vw = win.innerWidth ?? 0, vh = win.innerHeight ?? 0;
  const inside = (left, top, w, h) => ({ left: Math.max(gutter, Math.min(left, vw - gutter - w)), top: Math.max(gutter, Math.min(top, vh - gutter - h)) });
  // the page's controls outside every popover, read once, only when an answer is to be placed (`said`, below)
  let controls = null;
  const controlsNow = () => controls ??= [...doc.querySelectorAll(CONTROLS)]
    .filter((c) => typeof c.getBoundingClientRect === "function" && c.closest?.(".pop") == null)
    .map((c) => c.getBoundingClientRect()).filter((b) => b.width > 0 && b.height > 0 && b.bottom > 0 && b.top < vh && b.right > 0 && b.left < vw);
  // the height of an answer docked at the window's bottom, given to the page's end (0: none is)
  let dockedHeight = 0;
  // the answers shown now, by `roomKey`: the room of one no longer shown is given back
  const shownSaid = new Set();
  for (const el of doc.querySelectorAll(".pop[data-anchor]")) {
    const a = anchorOf(doc, el);
    if (a === null || typeof a.getBoundingClientRect !== "function") { el.hidden = true; continue; }
    el.hidden = false;
    const r = a.getBoundingClientRect();
    // measured as a popover, never as the bar it was docked as at the last placing (a bar's width is the window's, and
    // a popover measured so never found a place again)
    el.classList?.remove?.("docked");
    // (a width tried at the last placing, below, is not this one's)
    const sized = typeof el.style?.setProperty === "function";
    if (sized) el.style.removeProperty("max-width");
    let w = el.offsetWidth, h = el.offsetHeight;
    const below = r.bottom + gap;
    // too tall for the room on either side: kept inside the window, over its anchor, rather than past the window's edge
    // where no scroll reaches it (a fixed box)
    const side = below + h <= vh - gutter || r.top - gap - h < gutter ? below : r.top - gap - h;
    let at = inside(r.right - w, side, w, h);
    // AN ANSWER (`said`: what an Add or a Sync now answered, up until it is dismissed) NEVER COVERS ANOTHER CONTROL
    // (issue 884: under a row's actions it covered the next row's Sync now and Remove), and is never a way through to
    // one (a tap on its words once added the table under it): it goes where it covers none — under its anchor, over it,
    // or beside it on its left, level with its top or its bottom, else the nearest place in the window that covers none,
    // wider or narrower if it must — and where every place covers one (a phone's rows, a long answer beside a narrow
    // list), it is a bar fixed at the window's bottom (`docked`), the page given its height at its end (`--docked-h`), so
    // every row can be scrolled clear of it
    let docked = false;
    if (el.classList?.contains("said")) {
      const all = controlsNow();
      const covers = (p) => all.some((b) => b.left < p.left + w - 0.5 && b.right > p.left + 0.5 && b.top < p.top + h - 0.5 && b.bottom > p.top + 0.5);
      const near = [at, inside(r.right - w, below, w, h), inside(r.right - w, r.top - gap - h, w, h), inside(r.left - gap - w, r.top, w, h), inside(r.left - gap - w, r.bottom - h, w, h)];
      // none of those: the nearest place to it that covers none (issue 1033: a long failure under a row covered the next
      // rows' buttons), tried on a grid of 32 px from beside it outwards — only when the five above are all taken
      const nearest = () => {
        const xs = Array.from({ length: Math.ceil(vw / 32) + 1 }, (_, i) => gutter + i * 32).filter((x) => x <= vw - gutter - w);
        const ys = Array.from({ length: Math.ceil(vh / 32) + 1 }, (_, i) => gutter + i * 32).filter((y) => y <= vh - gutter - h);
        const from = { left: r.left - gap - w, top: r.top };
        return xs.flatMap((left) => ys.map((top) => ({ left, top })))
          .sort((a, b) => Math.abs(a.left - from.left) + Math.abs(a.top - from.top) - Math.abs(b.left - from.left) - Math.abs(b.top - from.top))
          .find((p) => !covers(p));
      };
      let clear = near.find((p) => !covers(p)) ?? nearest();
      // still none: the same words wider (so shorter), then narrower (so taller), before it is docked
      for (const width of ["min(46rem, calc(100vw - 32px))", "min(38rem, calc(100vw - 32px))", "min(22rem, calc(100vw - 32px))"]) {
        if (clear !== undefined || !sized) break;
        el.style.setProperty("max-width", width);
        w = el.offsetWidth; h = el.offsetHeight;
        clear = nearest();
      }
      if (clear === undefined && sized) { el.style.removeProperty("max-width"); w = el.offsetWidth; h = el.offsetHeight; }
      docked = clear === undefined;
      el.classList.toggle("docked", docked);
      if (!docked) at = clear;
      // THE ROOM AT THE PAGE'S END IS KEPT while the answer is shown: scrolled into that room, an answer finds a place
      // there that covers nothing and leaves the bar, and the room going with it shortened the page under the scroll,
      // which the browser pulled back, so the last rows could never be scrolled clear of it (a phone's Tables list)
      // An answer in a page not shown has no box (its section is hidden): it keeps no room, or every other page ended in
      // blank space until the reader went back and dismissed it (issue 1049's review). It docks afresh when its page is
      // shown again.
      if (el.offsetWidth > 0 || el.offsetHeight > 0) {
        const room = Math.max(docked ? el.offsetHeight : 0, dockRoom.get(roomKey(el)) ?? 0);
        if (room > 0) dockRoom.set(roomKey(el), room);
        dockedHeight = Math.max(dockedHeight, room);
        shownSaid.add(roomKey(el));
      }
      // A TAP ON IT IS ITS OWN (the owner's re-check: a finger 2 px inside the docked bar's top pressed the Add above it):
      // a browser moves a tap to the nearest control under the finger, and only a box that answers a click is one — so it
      // answers one (`keepsTap`), and docked, a band above it, unseen, is its own too (app.css)
      el.onclick = keepsTap;
      // what the person scrolled in it stays where they put it, whatever writes the page again (a poll, a pointerup)
      const key = `${el.dataset.anchor}|${(el.textContent ?? "").slice(0, 200)}`;
      el.onscroll = () => { popScroll.set(key, el.scrollTop); };
      const kept = popScroll.get(key);
      if (kept !== undefined && el.scrollTop !== kept) el.scrollTop = kept;
    }
    el.style.left = docked ? "" : `${Math.round(at.left)}px`;
    el.style.top = docked ? "" : `${Math.round(at.top)}px`;
    placed.push(el);
  }
  for (const key of [...dockRoom.keys()]) if (!shownSaid.has(key)) dockRoom.delete(key);
  doc.documentElement?.style?.setProperty?.("--docked-h", `${Math.ceil(dockedHeight)}px`);
  return placed;
}

/** The room at the page's end each answer docked at the window's bottom keeps while it is shown (`placePops`), by
 *  `roomKey`: its anchor and its words. */
const dockRoom = new Map();
const roomKey = (el) => `${el.dataset.anchor}|${(el.textContent ?? "").slice(0, 200)}`;

/** What a person clicks or types in: what an answer's popover must not cover (`placePops`). */
const CONTROLS = "button, a[href], input, select, textarea, summary";

/** An answer's click on itself, not on one of its own buttons or links: kept by it, so the page's own handler (a menu
 *  closed by a click elsewhere) never takes a tap on the answer for a tap outside it. What makes the answer a target
 *  a browser's touch adjustment keeps a tap on, rather than moving it to a control nearby. */
const keepsTap = (e) => { if (e.target?.closest?.(CONTROLS) == null) e.stopPropagation?.(); };

/** How far each answer was scrolled, by its anchor and its words (`placePops`): a write replaces the element. */
const popScroll = new Map();

/** A text with its Copy button (`copyClick` copies what the `<code id>` holds): a URL, a psql line, a password. */
export const copyable = (id, text, afterHtml = "") =>
  `<span class="copyrow"><code id="${esc(id)}">${esc(text)}</code> ${button("Copy", { copy: id }, "small", { room: ROOMS.copy })}${afterHtml ? ` ${afterHtml}` : ""}</span>`;

/** A block of code with its Copy button (`copyClick` copies what the `<code id>` holds): a command or a client's settings,
 *  its lines kept as they are and scrolled inside its own box, so a long line never widens the page. `afterHtml`: under
 *  the Copy (a "Shown once" badge). */
export const copyBlock = (id, text, afterHtml = "") =>
  `<div class="copyblock"><pre><code id="${esc(id)}">${esc(text)}</code></pre>` +
  `<span class="copyblock-side">${button("Copy", { copy: id }, "small", { room: ROOMS.copy })}${afterHtml}</span></div>`;

/** How long a Copy button says Copied (or what to press) before it says Copy again. */
export const COPIED_MS = 2000;

/**
 * A COPY BUTTON CLICKED (`data-copy`, a `copyable`'s), on whichever page: its code's text to the clipboard, the button
 * then saying Copied for COPIED_MS and Copy again. When the clipboard refuses (no permission, an insecure origin, a
 * browser setting), the text is selected and copied as a selection is (`execCommand("copy")`); when that fails too, it
 * stays selected and the button says what to press (in its room: `ROOMS.copy`). null for a button that is no Copy, so a page's `click` asks it first.
 */
export function copyClick(d, button, { doc, win }) {
  if (d.copy === undefined) return null;
  const el = doc.getElementById(d.copy);
  const text = el?.textContent ?? "";
  const say = (word) => {
    button.textContent = word;
    if (button.dataset) button.dataset.copied = "";
    win.setTimeout?.(() => { button.textContent = "Copy"; if (button.dataset) delete button.dataset.copied; if ("title" in button) button.title = ""; }, COPIED_MS);
  };
  return Promise.resolve().then(() => win.navigator.clipboard.writeText(text)).then(() => say("Copied"), () => {
    // no clipboard: the text selected, and copied as a selection is (what a person's own Copy would do)
    const selection = win.getSelection?.();
    if (el && selection) selection.selectAllChildren(el);
    let copied = false;
    try { copied = doc.execCommand?.("copy") === true; } catch { copied = false; }   // refused outright: said below, the text left selected
    // what to press, in the button's own room (ROOMS.copy: it never grows); the whole sentence its title
    const mac = /Mac|iPhone|iPad/.test(win.navigator.platform ?? win.navigator.userAgent ?? "");
    if (!copied && "title" in button) button.title = `Selected: press ${mac ? "⌘C" : "Ctrl+C"} to copy it`;
    say(copied ? "Copied" : mac ? "Press ⌘C" : "Ctrl+C");
  });
}

/** What the request log does not list (src/cli/commands.ts `UNLISTED_STATEMENTS`, held equal by the tests): a statement
 *  that reads no synced table is the catalog's to answer, and not recorded — so a `select 1` never shows on Queries. */
export const UNLISTED_STATEMENTS = "A statement that reads no synced table (select 1, SET, SHOW, a BI tool's catalog queries) is answered but not listed";

/** The hash of the page that makes a user (src/web/app.js PAGES): where Queries' empty log's Create a user leads. */
export const USERS_HASH = "#users";

/** Why a page offers no control that changes anything (`/api/state` `pageReadOnly`), in its own words — `what` is what is
 *  not done from it ("Tables are not added, removed or synced") — as the Tables and Users pages say it; "" when it may. */
export const readOnlyLine = (what, why) => why == null ? "" : `<p class="count">${esc(what)} from this page: ${esc(why)}.</p>`;

/** Why the page changes no table (`/api/state` `pageReadOnly`), or null — null too on a read-only page whose tables are
 *  still changed from it (`pageReadOnlyAllow` has `tables`: MASON_UI_READ_ONLY_ALLOW=tables, whose routes the run serves). */
export const tablesReadOnly = (s) => (s?.pageReadOnlyAllow ?? []).includes("tables") ? null : s?.pageReadOnly ?? null;

/** Why the page changes no user (`/api/state` `pageReadOnly`), or null — null too on a read-only page whose users are
 *  still changed from it (`pageReadOnlyAllow` has `users`: MASON_UI_READ_ONLY_ALLOW=users, whose routes the run serves). */
export const usersReadOnly = (s) => (s?.pageReadOnlyAllow ?? []).includes("users") ? null : s?.pageReadOnly ?? null;

/** On a server's page the Postgres URL's host is the server's own view of itself: said beside it, as a tool elsewhere
 *  needs the server's address. "" off a server, and where the URL is the address a client reaches (`pg.public`: mason
 *  serve's MASON_PG_PUBLIC_URL, src/cli/pg-url.ts clientLink). */
export const serverHostNote = (pg, served) => !served || pg.public === true ? ""
  : `<p class="tip">This is the server's address for itself. A tool on another machine uses the server's own address in place of ${code(pg.host ?? "localhost")}.</p>`;

/** Nothing to show, quietly: ONE line of muted text, one short sentence (`text`, escaped), and what may follow it in the
 *  same line (`moreHtml`: HTML, a command in code()) — no box, no icon, the same on every page. */
export const empty = (text, moreHtml = "") => `<p class="empty">${esc(text)}${moreHtml ? ` ${moreHtml}` : ""}</p>`;

/** Being asked: the words a reader (and a test) reads, over grey bars the size of what will come. */
export const skeleton = (lines = 3, what = "Asking Mason…") => `<div class="loading" aria-busy="true"><p class="dim">${esc(what)}</p>` +
  Array.from({ length: lines }, (_, i) => `<span class="skeleton${i === lines - 1 ? " half" : ""}"></span>`).join("") + "</div>";

/**
 * A <details> that STAYS OPEN across a refresh: a poll rewrites the part it is in, so whether it is open is the page's
 * state (`createOpenSet`), keyed by a stable id (`key`: a request's id, a table's name), never the element's.
 * `summary` is text, `bodyHtml` HTML. `details(key, "More", body, opened.has(key))`.
 */
export const details = (key, summary, bodyHtml, open = false, cls = "") =>
  `<details${cls ? ` class="${esc(cls)}"` : ""} data-open="${esc(key)}"${open ? " open" : ""}><summary>${esc(summary)}</summary>${bodyHtml}</details>`;

/**
 * The open <details> of a page, by key: `has(key)` for the renderer; `toggle(target)` is the page's `toggle` (the shell
 * hears every details open or close): null when it is no keyed details or nothing changed (the toggle a rewrite causes
 * itself), else true, and the shell writes the page again.
 */
export function createOpenSet() {
  const open = new Set();
  return {
    open,
    has: (key) => open.has(String(key)),
    toggle(target) {
      const key = target?.dataset?.open;
      if (typeof key !== "string" || key === "") return null;
      const now = target.open === true;
      // nothing changed: the toggle a rewrite causes itself — but a click asked for what is already the state, so the
      // element shown disagrees with it, and is written again
      if (now === open.has(key)) return target.clicked === true ? true : null;
      if (now) open.add(key); else open.delete(key);
      return true;
    },
  };
}

// ------------------------------------------------------------------ large data: what the page writes is bounded

/** A text cut to `max` characters with an ellipsis (a title, a cell): the page never writes a 64 KiB statement into an
 *  attribute or a row; the whole of it is behind its details, itself capped (`capped`). */
export const clip = (s, max) => { const t = String(s ?? ""); return t.length <= max ? t : `${t.slice(0, Math.max(0, max - 1))}…`; };

/** The most of a text a title attribute carries (a statement's, an error's). */
export const TITLE_MAX = 1000;

/** A text as a details shows it, at most `max` characters: `{ text, cut }`, `cut` what is said after it when it was cut
 *  ("the first 16.0 KiB of 64.0 KiB: … has it whole"; `whole` names where). */
export function capped(s, max, whole) {
  const t = String(s ?? "");
  if (t.length <= max) return { text: t, cut: "" };
  return { text: t.slice(0, max), cut: `the first ${fileSize(max)} of ${fileSize(t.length)}: ${whole} has it whole` };
}

/** "Showing 100 of 800" and the buttons that write more (`data-show-more`, `data-show-all` = `key`): under a list the page
 *  writes at most `shown` rows of. "" when every row is shown. */
export function moreRows(key, shown, total, step) {
  if (shown >= total) return "";
  return `<div class="more"><p class="dim">Showing ${n(shown)} of ${n(total)}.</p>` +
    `${button(`Show ${n(Math.min(step, total - shown))} more`, { showMore: key }, "small")} ${button(`Show all ${n(total)}`, { showAll: key }, "small")}</div>`;
}

// ------------------------------------------------------------------ sorting a table by a column

/** A sort: `{ key, dir }`, dir "asc" or "desc". The column clicked again turns it round; another starts at `first`. */
export const nextSort = (sort, key, first = "desc") => sort.key === key ? { key, dir: sort.dir === "asc" ? "desc" : "asc" } : { key, dir: first };

/** A sortable column's header: a button (`data-sort-table`, `data-sort-key`) whose arrow and `aria-sort` say the order. */
export function sortTh(table, key, label, sort, cls = "") {
  const on = sort.key === key;
  const aria = on ? (sort.dir === "asc" ? "ascending" : "descending") : "none";
  return `<th scope="col" aria-sort="${aria}"${cls ? ` class="${esc(cls)}"` : ""}><button type="button" class="sort${on ? " on" : ""}" data-sort-table="${esc(table)}" data-sort-key="${esc(key)}">` +
    `${esc(label)}<span class="arrow" aria-hidden="true">${on ? (sort.dir === "asc" ? "↑" : "↓") : "↕"}</span></button></th>`;
}

/** A list sorted by `value(item)` (a number or a string; null last whatever the order), stably, without changing it. */
export function sortedBy(list, value, dir) {
  const sign = dir === "asc" ? 1 : -1;
  return list.map((x, i) => ({ x, i, v: value(x) })).sort((a, b) => {
    if (a.v === null || a.v === undefined) return b.v === null || b.v === undefined ? a.i - b.i : 1;
    if (b.v === null || b.v === undefined) return -1;
    return (a.v < b.v ? -1 : a.v > b.v ? 1 : 0) * sign || a.i - b.i;
  }).map((e) => e.x);
}
