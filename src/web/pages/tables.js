/**
 * THE TABLES PAGE (#tables): the database's tables, as `mason tables` lists them, in TWO lists one above the other: the
 * tables added (Added), then the tables not added (Not added). An added table shows its
 * copy's sync — state, rows, last sync and its age, how long it took, the copy's own size, and in replication mode its
 * stream state — and its error, with Sync (POST /api/sync, `mason sync`) and Remove (POST /api/remove, `mason remove`),
 * and on its note which columns it syncs, a button that opens its column form (POST /api/pick, `mason add --columns`);
 * one not added shows its rows and key and why it cannot be added as it is, with Add, Columns… and Name its key…
 * (POST /api/pick, `mason add`). A search box filters both lists by name, and Failed only lists the failed tables alone
 * (`#tables?show=failed`, where the Overview's card leads). With hundreds of tables the page writes the first
 * TABLE_ROWS that pass, the added first, and "Show N more" / "Show all" (the search is over all of them, at once); a
 * long name wraps whole. Reads `/api/state` every poll (lean: no table's columns) and `/api/usage`'s
 * `copySizes` and `unsized` every minute; a table's columns once, when its Columns… or Name its key… form opens
 * (`GET /api/tables/<table>/columns`, `columnsPath`).
 */
import { msText, bytesText, button, card, cards, code, createOpenSet, moreRows, details, empty, entryName, esc, fileSize, firstLine, json, n, renderFailure, spanText, duration, status, streamRows, updatedCountText, utcText, pop, actId, ROOMS, POLL_MS, readOnlyLine, tablesReadOnly, sendButton, failurePop, listTable } from "../shared.js";
import { copyBar, copyingCount, createMonotone, tableLine } from "./status.js";

/** `/api/usage` asked for the copies' own sizes alone: the last minute's samples (none needed), and `copySizes`. */
const SIZES_PATH = "api/usage?since=1m";

/** Where one table's columns are read, when its form opens (src/cli/run-server.ts tableColumns): never with the state,
 *  which is polled every 2 s and would carry every table's (3.4 MB at 800 tables of 50 columns). */
/** A table's sync events: Observability › Sync events narrowed to it (src/web/pages/syncs.js `route`), over the week (its
 *  copy and failures are rarely in the last 15 minutes, the default range's). */
export const syncsHref = (table) => `#observability/syncs?table=${encodeURIComponent(table)}&range=7d`;
export const columnsPath = (table) => `api/tables/${encodeURIComponent(table)}/columns`;

/** A table's sync in one word (`/api/state` `tables[].sync.state`, src/cli/readiness.ts `syncStateOf`). */
const SYNC_WORDS = { synced: "Synced", syncing: "Syncing", "catching-up": "Finishing sync", behind: "Behind", failed: "Failed", waiting: "Waiting" };

/** A table's name, escaped, with a place to break after each `.` and `_` (`<wbr>`): it wraps there in its cell rather
 *  than being cut (issue 884). */
export const nameBreaks = (table) => esc(table).replace(/([._])/g, "$1<wbr>");

/** Whether a table's name has the search box's text (any case; nothing typed: every table). */
const nameMatches = (table, filter) => !filter || table.toLowerCase().includes(filter.trim().toLowerCase());

/**
 * WHAT A SYNC DID, as `mason sync` prints it from `POST /api/sync`'s answer (src/cli/sync.ts `syncedReport`, held equal
 * by the tests): the rows added, updated and deleted, a line per table, and what happens next to each table synced (`syncedTips`:
 * an `off` one stays as of this sync). A table whose sync is replication was not polled: its line says where the stream
 * is (`streamed`), and a sync of those alone has nothing to sync.
 */
export function syncedReport(b, picked, tables) {
  const streamed = b.streamed ?? [];
  const streamedRows = streamed.map((t) => [t.table, `${t.state}${t.why ? `: ${t.why}` : ""} · the stream has applied the database's changes through ${t.position}`]);
  if (b.tables.length === 0 && streamed.length > 0) {
    return { headline: `Nothing to sync: logical replication keeps ${picked.join(", ")} current.`, details: streamedRows, tips: [] };
  }
  const sum = (k) => b.tables.reduce((a, t) => a + t[k], 0);
  const streamedNames = new Set(streamed.map((t) => t.table));
  const polled = picked.filter((t) => !streamedNames.has(t));
  return {
    headline: `Synced ${polled.join(", ")}: ${n(sum("added"))} added, ${updatedCountText(sum("updated"), "poll")}, ${n(sum("deleted"))} deleted${streamedRows.length ? `; logical replication keeps ${streamedRows.map((r) => r[0]).join(", ")} current` : ""}.`,
    details: [...b.tables.map((t) => [t.table, `${n(t.added)} added, ${updatedCountText(t.updated, "poll")}, ${n(t.deleted)} deleted, ${n(t.rows)} rows now · ${msText(t.ms)}`]), ...streamedRows],
    tips: syncedTips(tables),
  };
}

/** What happens to each table synced after now, by its sync (src/cli/sync.ts `syncedTips`, in the page's words: the
 *  page's way to sync again is its Sync now, where the CLI names mason sync): an `off` table stays as of this sync
 *  until the next one, a polled one is polled again after its interval. */
function syncedTips(tables) {
  return tables.flatMap((t) => {
    const k = t.kept;
    if (k?.by !== "poll") return [];
    return [k.sync.mode === "off" ? `${t.table}'s sync is off, so it stays as it is now until you press Sync now again.`
      : `${t.table} is polled every ${k.sync.every}. Its next poll is one interval from now.`];
  });
}

/** A SYNC NOW OF A TABLE ALREADY SYNCING (`busy`, issue 1007): the run's words for what is happening and since when,
 *  its way out (a second sync is never started beside it), and the way to follow it on the page — its row — where the
 *  run's refusal names `mason status` for the command line. Said as progress, never as a failure (issue 1039). */
export function busyHere(f) {
  const said = /[.!?]$/.test(f.message) ? f.message : `${f.message}.`;
  return { headline: said, note: `${f.fix ? `${f.fix} ` : ""}Its row shows when it ends.` };
}

/** A Sync now of a table already syncing, beside its Sync (`busyHere`'s words): progress, as a sync's answer is said
 *  (`renderSynced`), never a failure's mark or alert, with Dismiss. */
function renderBusy(b) {
  return `<div class="done syncing" role="status"><p class="headline">${nameBreaks(b.headline)}</p><p class="note">${esc(b.note)}</p>` +
    `${button("Dismiss", { dismissSynced: "", popClose: "" }, "small")}</div>`;
}

/** A sync's answer said as `mason sync` says it, with Dismiss. `s`: the state, for the tables not kept current;
 *  `picked`: the tables the sync covered (one, from its Sync now; more from a `mason sync` the page saw running). */
function renderSynced(b, table, s, picked = [table]) {
  const r = syncedReport(b, picked, s.tables.filter((t) => picked.includes(t.table)));
  // a table's name in it wraps after its . and _ (`nameBreaks`), never squeezing what is beside it (issue 884)
  return `<div class="done"><p class="headline">${nameBreaks(r.headline)}</p>` +
    `<dl class="facts">${r.details.map(([k, v]) => `<dt>${nameBreaks(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>${r.tips.map((x) => `<p class="tip">${nameBreaks(x)}</p>`).join("")}` +
    `${button("Dismiss", { dismissSynced: "", popClose: "" }, "small")}</div>`;
}


/** How many of the tables that pass the filters the page writes at once; "Show N more" writes as many again. */
const TABLE_ROWS = 100;

/**
 * THE TWO LISTS, as they are LAID OUT: the names of the added tables (whatever their sync's word), Added, and of those
 * not added, Not added, each in the order `/api/state` `tables` has them — Added is written first, so the first
 * TABLE_ROWS written begin with every added table. The page lays them out when the page is shown, and again only when
 * the search box's text or Failed only changes (`m.order`, below): a table added or removed in between keeps its row in
 * its list, its state changing in place, because a row that jumped to the other list the moment its Add answered would
 * pull the next row under the pointer (a click moves no other row).
 */
export const layoutOf = (tables) => ({ added: tables.filter((t) => t.added).map((t) => t.table), other: tables.filter((t) => !t.added).map((t) => t.table) });

/** The tables in a layout (`layoutOf`'s `{ added, other }`): `{ added, other }`, each table in the list and at the place
 *  the layout put it; a table the layout has not met (new in the catalog since) after them, in the list its added mark
 *  says; one gone from the catalog gone. No layout: laid out now. */
export function inLayout(tables, order = null) {
  const o = order ?? layoutOf(tables);
  const byName = new Map(tables.map((t) => [t.table, t]));
  const met = new Set([...o.added, ...o.other]);
  const fresh = layoutOf(tables.filter((t) => !met.has(t.table)));
  const of = (names) => names.filter((x) => byName.has(x)).map((x) => byName.get(x));
  return { added: of([...o.added, ...fresh.added]), other: of([...o.other, ...fresh.other]) };
}

/** Whether an added table's copy or sync failed (Failed only, the Overview's failed card). */
const failedTable = (t) => t.added && (t.sync?.state === "failed" || Boolean(t.error));

/** What brought a copy current, in a web developer's words (`/api/state` `tables[].sync.syncedBy` keeps the mechanism's
 *  name for an operator: copy, poll, catch-up, stream). */
export const SYNCED_BY = { copy: "read whole", poll: "changes checked", "catch-up": "changes checked", stream: "streamed" };
/** How long a sync took, as the commands say it (`spanText`) but for one under a tenth of a second, which is not worth a
 *  digit: `<0.1 s`; what did it is the cell's title (`tookTitle`: the column stays narrow enough for Sync and Remove). */
export const tookText = (y) => y.syncSeconds < 0.1 ? "<0.1 s" : spanText(y.syncSeconds);
export const tookTitle = (y) => SYNCED_BY[y.syncedBy] ?? String(y.syncedBy);

/** A table's facts as `mason tables` says them on its line (src/cli/commands.ts `tableFacts`): its size, its key, and
 *  added or why it cannot be added as it is (null: neither). */
export function tableFacts(t) {
  return { size: t.rows === null ? "rows unknown" : `~${n(t.rows)} rows`, key: t.key.length ? `key ${t.key.join(", ")}` : "no key",
    state: t.added ? "added" : t.reason ? `cannot be added as it is: ${t.reason}` : null };
}

/** What the page says for a table added, from `/api/pick`'s answer (`mason add --json`'s `added` entry): its line, then
 *  its notes — its sync, a poll's cost, the key added to the columns asked, the secret-looking columns left out. The
 *  facts are `mason add`'s (src/cli/commands.ts `addedLines`), in the page's words: no sources file, and the page's way
 *  to change a table's sync (its Sync button) where `mason add` names `--sync`. */
/** The columns an entry syncs, from `/api/pick`'s answer: every column, every column but some, or the columns named. */
const columnsWords = (b) => b.columns === null ? (b.exclude.length ? `every column but ${b.exclude.join(", ")}` : "every column") : `the columns ${b.columns.join(", ")}`;
/** Bytes as the CLI says them in a disk note (src/duck/disk-fit.ts `humanBytes`: held equal by tests/web-page.test.ts). */
export function diskBytes(n) {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  let i = 0, v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  return `${i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

/** A table added (or saved) anyway though it likely won't fit on disk, or whose disk was not checked: `mason add`'s note
 *  (src/cli/commands.ts `addedLines`, src/duck/disk-fit.ts `diskFitNote`), as a sentence; null otherwise. */
export function diskNote(d) {
  if (d == null) return null;
  if (typeof d.unknown === "string") return `Its room on disk was not checked: ${d.unknown}.`;
  if (d.fits !== false) return null;
  const room = Math.max(0, d.freeBytes - d.reserveBytes - d.pendingBytes);
  return `Added anyway: it likely won't fit on disk: it needs about ${diskBytes(d.estimateBytes)}, and ${diskBytes(room)} is free for it, beside ${diskBytes(d.reserveBytes)} kept for queries that spill to disk.`;
}

export function addedLines(b) {
  const copies = columnsWords(b);
  const s = b.skippedSecrets;
  const name = entryName(b.table);
  const change = "Its Sync button changes this.";
  const sync = b.bigOff ? `Its sync is set to Off: it has more than 1,000,000 rows, and each poll would scan the whole table on your database. Press Sync now to sync it. ${change}`
    : b.notReplicated ? `Its sync is set to every 5 minutes, not Live: ${b.notReplicated}. ${change}`
    : b.sync.value === "off" ? `Its sync is Off: after its first sync, it syncs only when you press Sync now. ${change}`
    : b.sync.value === "replication" ? `Its sync is Live: after its first sync, changes stream from your database's change log. ${change}`
    : `Its sync is ${syncWords(b.sync.value).toLowerCase()}: after its first sync, Mason checks it for changes on that schedule. ${change}`;
  return { line: `Added ${b.table}: ${copies}${b.key ? `, keyed by ${b.key.join(", ")}` : ""}${b.already ? " (it was already added)" : ""}.`, notes: [
    sync,
    ...(b.pollCost !== null ? [b.pollCost] : []),
    ...(diskNote(b.disk) !== null ? [diskNote(b.disk)] : []),
    ...(b.addedKey.length ? [`Its key ${b.addedKey.join(", ")} was added to its columns: a synced table always keeps its key.`] : []),
    // only the command can add a column left out of a table already added: named
    ...(s.length ? [`Left out ${s.join(", ")}: ${s.length === 1 ? "it looks" : "they look"} like ${s.length === 1 ? "a secret" : "secrets"}, ` +
      `which anyone with a user's password could read. To sync ${s.length === 1 ? "it" : "one"}, run mason add ${name} --include ${s[0]}.`] : []),
  ] };
}

/** What the page says for the tables removed (`mason remove`'s facts, src/cli/commands.ts `removedReport`, without the
 *  sources file it names). */
export function removedReport(removed) {
  return { headline: `Removed ${removed.join(", ")}.`, details: [],
    tips: [`Mason stopped syncing ${removed.length === 1 ? "it" : "them"} and deleted ${removed.length === 1 ? "its synced data" : "their synced data"}.`] };
}

/**
 * `POST /api/pick`'s body for a table added: the columns ticked as `--columns`, the key's as `--key`, each left out when
 * none is ticked (none: every column, as `mason add <table>` copies; no key: its primary key). What the lists may hold
 * is the server's to judge (src/cli/run-server.ts `pick`), never the page's.
 */
export const pickBody = (table, columns = [], key = [], yes = false) => ({ table, picked: true, ...(columns.length ? { columns } : {}), ...(key.length ? { key } : {}), ...(yes ? { yes } : {}) });

/** A table just added (`/api/pick`'s answer, `mason add --json`'s `added` entry): `addedLines`. `saved`: the answer to a
 *  Sync choice saved (`"sync"`, or true) or a column form saved (`"columns"`), which says what was saved and the notes
 *  after it, never "Added" (the table was added before); the same columns saved again say nothing changed. */
export function renderTableAdded(b, saved = false) {
  const l = addedLines(b);
  const savedSync = saved === true || saved === "sync";
  const name = entryName(b.table);
  // a sync saved as the sync for all tables says so (issue 1217): it changes when that does
  const head = savedSync ? (b.sync.from === "entry" ? `Saved ${name}'s sync.` : `Saved ${name}'s sync: the same as all tables.`)
    : saved === "columns" ? (b.already ? `Nothing changed: ${name} already syncs ${columnsWords(b)}.` : `Saved ${name}'s columns: ${columnsWords(b)}.`)
    : l.line;
  // after a column form, its sync is as it was: not said again
  const notes = savedSync ? [l.notes[0].replace(" Its Sync button changes this.", ""), ...l.notes.slice(1)] : saved === "columns" ? l.notes.slice(1) : l.notes;
  return `<div class="done"><p class="headline">${nameBreaks(head)}</p>${notes.map((x) => `<p class="note">${nameBreaks(x)}</p>`).join("")}` +
    `${button("Dismiss", { dismissOutcome: "", popClose: "" }, "small")}</div>`;
}

/** Tables just removed (`/api/remove`'s answer, `mason remove --json`'s shape): `removedReport`. */
export function renderTablesRemoved(b) {
  const r = removedReport(b.removed);
  return `<div class="done"><p class="headline">${nameBreaks(r.headline)}</p>${r.tips.map((x) => `<p class="tip">${nameBreaks(x)}</p>`).join("")}` +
    `${button("Dismiss", { dismissOutcome: "", popClose: "" }, "small")}</div>`;
}

const tick = (name, c, on) => `<label class="tick"><input type="checkbox" name="${name}" value="${esc(c.name)}"${on ? " checked" : ""}> ${code(c.name)} <span class="dim">${esc(c.type)}</span></label>`;

/**
 * THE COLUMNS' CHOICE OF BOTH COLUMN FORMS (an add's and an added table's): All columns — no list sent, every column and
 * any added later, as `mason add <table>` with no `--columns` — or Only these columns, its boxes under it (app.css hides
 * them while All is chosen, so nothing is written while the person ticks) and sent as `--columns`. Boxes left empty
 * read as "nothing chosen", never as "every column": so every column is a choice of its own. `which`: "all" | "only";
 * `on`: the names of the boxes ticked; `leaves`: the secret-looking columns All leaves out, said at All. With some left
 * out, All starts with the words of the row's label (`allBut`, issue 960): "All but 2 columns".
 */
function columnsField(legend, cols, which, on, leaves = []) {
  const all = leaves.length === 0 ? "All columns, and any added to the table later that do not look like secrets"
    : `${allBut(leaves.length)}. Left out because ${leaves.length === 1 ? "it looks like a secret" : "they look like secrets"}: ${leaves.join(", ")}. ` +
      "Columns added to the table later are synced too, unless they look like secrets.";
  const radio = (value, words) => `<label><input type="radio" name="which" value="${value}"${which === value ? " checked" : ""}> <span>${esc(words)}</span></label>`;
  return `<fieldset><legend>${esc(legend)}</legend><div class="radios">${radio("all", all)}${radio("only", "Only these columns")}</div>` +
    `<div class="only-cols">${cols.map((c) => tick("columns", c, on.includes(c.name))).join("")}</div></fieldset>`;
}

/** What a column form sends, from its fields (`FormData`): All sends no columns; Only these sends the boxes ticked.
 *  `sent` is what the person chose, written back when the save is refused. null: Only these with no box ticked, which
 *  the page refuses (an empty list would be sent as every column). */
export function columnsSent(f) {
  const which = f.get("which") === "only" ? "only" : "all";
  const boxes = f.getAll("columns"), key = f.getAll("key");
  if (which === "only" && boxes.length === 0) return null;
  return { columns: which === "only" ? boxes : [], key, sent: { which, columns: boxes, key } };
}
/** The page's own refusal of Only these with no box ticked (`columnsSent`), said over the form as a run's would be. */
export const NO_COLUMNS = Object.freeze({ message: "Tick the columns to sync, or choose All columns." });

/** The form that adds a table with the columns ticked (`--columns`) and, for one with no primary key, its key (`--key`).
 *  The ticks live in the document while the person ticks (the tables part is held still meanwhile: the page's `held`);
 *  `ticked`, what a refused submit sent, writes them back when the refusal is said over the form, in its popover. `cols` is what
 *  `GET /api/tables/<table>/columns` answered for it — { table, columns } or { table, failure } — or null while it is read. */
function pickForm(t, cols, ticked = null, adding = false) {
  const name = entryName(t.table);
  // while its add is sent, Cancel is held: the add is being answered
  const cancel = button("Cancel", { cancelChoose: "", popClose: "" }, "small", { disabled: adding });
  if (cols?.table !== t.table) return `<p class="dim">Reading ${esc(name)}'s columns…</p>${cancel}`;
  if ("failure" in cols) return `${renderFailure(cols.failure)}${cancel}`;
  const boxes = (field) => cols.columns.map((c) => tick(field, c, ticked?.[field]?.includes(c.name) ?? false)).join("");
  // All at first, its boxes all ticked under Only these, so choosing it starts from every column
  const which = ticked?.which ?? "all";
  const on = ticked?.columns ?? cols.columns.map((c) => c.name);
  return `<form class="pick" data-pick-form="${esc(t.table)}" autocomplete="off">` +
    (t.key.length ? "" : `<fieldset><legend>Its key: the columns that tell its rows apart</legend>${boxes("key")}</fieldset>`) +
    columnsField("The columns to sync", cols.columns, which, on) +
    `${sendButton(`Add ${name}`, "Adding…", {}, "primary small", { busy: adding, submit: true })} ${cancel}</form>`;
}

// ------------------------------------------------------------------ an added table's columns (issue 884)

/** The element an added table's column form opens from (the summary in its Columns column), and its popovers' anchor. */
export const columnsId = (table) => `columns-tables-${table}`;
/** The same control in the row's note, shown only while the Columns column has no room: its popovers' anchor then. */
export const columnsNoteId = (table) => `columns-note-tables-${table}`;

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));
const counted = (k, word) => `${n(k)} ${word}${k === 1 ? "" : "s"}`;

/**
 * WHICH COLUMNS AN ADDED TABLE SYNCS, IN A FEW WORDS (its row's note): "All columns", "5 of 12 columns" or "All but 1
 * column", from `/api/state` `tables[].entry`, `addedColumns` and `columnCount`; the columns themselves are its title.
 * null for a table not added, and from a run that does not say them.
 */
export function columnsSummary(t) {
  const e = t.entry, all = t.columnCount, syncs = t.addedColumns;
  if (!t.added || !e || typeof all !== "number" || !Array.isArray(syncs)) return null;
  // its columns changed on the database: what is synced now, and what its whole read syncs next (issue 977)
  if (Array.isArray(t.columnsPending)) {
    return { text: "Columns changed, syncing again", title: `Synced now: ${syncs.join(", ")}. After this sync: ${t.columnsPending.join(", ")}` };
  }
  if (e.columns !== null) return { text: `${n(syncs.length)} of ${counted(all, "column")}`, title: `Synced: ${syncs.join(", ")}` };
  const out = leftOut(t);
  if (out.count > 0) return { text: allBut(out.count), title: out.names ? `Every column but ${out.names.join(", ")}` : `Its entry leaves out ${e.exclude.join(", ")}` };
  return { text: "All columns", title: "Every column, and any column added to the table later that does not look like a secret" };
}

/** The words an added table's row and its column form's All both start with when columns are left out (issue 960). */
const allBut = (k) => `All but ${counted(k, "column")}`;

/**
 * THE COLUMNS AN ADDED TABLE LEAVES OUT while its entry syncs every column (no `columns:`): how many, and which. The one
 * place its row's label (`columnsSummary`) and its column form's All (`columnsForm`) take them from, so the two cannot
 * disagree (issue 960). The table has `columnCount` columns and syncs `addedColumns`, so `count` is the difference.
 * `names` are its `exclude:` less what it syncs (a key column is synced whatever `exclude:` says) and less any name the
 * table has no column of. Such a name is a mistake of the file (the run refuses the entry), and the lean state cannot
 * tell which name it is: `columns`, the table's own (the column form's read), tells them apart; without them, `names`
 * is null when the names are not as many as the columns left out. `{ count: 0, names: [] }` for an entry with `columns:`.
 */
export function leftOut(t, columns = null) {
  const e = t.entry, syncs = t.addedColumns ?? [];
  if (!e || e.columns !== null) return { count: 0, names: [] };
  const names = e.exclude.filter((c) => !syncs.includes(c) && (columns === null || columns.includes(c)));
  const count = typeof t.columnCount === "number" ? t.columnCount - syncs.length : names.length;
  return { count, names: names.length === count ? names : null };
}

/**
 * WHAT AN ADDED TABLE'S COLUMN FORM TICKS WHEN IT OPENS: its entry's `columns:`; none for every column (`{}`, or the
 * `exclude:` every column writes: the secret-looking columns, `everyColumnLeavesOut`); its `key:`. An entry the boxes
 * cannot show (an `exclude:` written by hand, or every column with a secret-looking one kept on purpose) is
 * `exact: false`: its boxes are the columns synced now, and `said` is what the entry says — saving replaces it, which
 * the form says first.
 */
export function columnsChoice(t, columns = null) {
  const e = t.entry, key = e.key ?? [];
  if (e.columns !== null) return { exact: true, columns: e.columns, key };
  const leaves = t.everyColumnLeavesOut ?? [];
  if (sameSet(e.exclude, leaves)) return { exact: true, columns: [], key };
  // what it syncs, from the one count of what it leaves out (`leftOut`): never a name the table has no column of
  const out = leftOut(t, columns).names ?? e.exclude, kept = leaves.filter((c) => !e.exclude.includes(c));
  return { exact: false, columns: t.addedColumns ?? [], key,
    said: out.length ? `every column but ${out.join(", ")}` : kept.length ? `every column, ${kept.join(", ")} included` : "every column" };
}

/**
 * `POST /api/pick`'s body when an added table's column form is saved (as `mason add <table> --columns …`): the boxes
 * ticked — but when they say what its entry says, the entry's own lists in its own order, so the run finds nothing
 * changed (`already`), writes nothing and starts no sync.
 */
export function columnsBody(t, columns = [], key = [], yes = false) {
  const c = columnsChoice(t), e = t.entry;
  const keyCols = t.key.length ? t.key : key;
  const withKey = (xs) => [...new Set([...xs, ...keyCols])];
  const sameKey = t.key.length > 0 || sameSet(key, c.key);
  const same = e.columns === null ? columns.length === 0 : sameSet(withKey(columns), withKey(e.columns));
  return c.exact && sameKey && same ? pickBody(t.table, e.columns ?? [], e.key ?? []) : pickBody(t.table, columns, key, yes);
}

/** What saving a column form costs, said before it is saved (issue 884): the table synced again in full, its synced
 *  data queried meanwhile; the same choice changes nothing. `exact`: whether saving the same boxes writes nothing. */
export function columnsCost(t, exact = true) {
  const name = entryName(t.table);
  return `Saving different columns syncs ${name} again in full from your database${t.rows !== null ? ` (~${n(t.rows)} rows)` : ""}: ` +
    `that takes a while, and on a big table it adds load to your database. Its synced data can still be queried until the new sync finishes. ` +
    (exact ? "Saving the same columns changes nothing and starts no sync." : "Saving the same columns starts no sync.");
}

/**
 * AN ADDED TABLE'S COLUMN FORM (a dialog beside its columns' summary, `pop`): its columns ticked as its entry says
 * (`columnsChoice`), its key for a table with no primary key, what saving costs, Save and Cancel. `cols`: what
 * `GET /api/tables/<table>/columns` answered ({ table, columns } | { table, failure }, null while read); `ticked`: the
 * boxes a refused save sent, written back; `saving`: its save is asked.
 */
export function columnsForm(t, cols, ticked = null, saving = false) {
  const name = entryName(t.table);
  const cancel = button("Cancel", { cancelChoose: "", popClose: "" }, "small", { disabled: saving });
  if (cols?.table !== t.table) return `<p class="dim">Reading ${esc(name)}'s columns…</p>${cancel}`;
  if ("failure" in cols) return `${renderFailure(cols.failure)}${cancel}`;
  const names = cols.columns.map((x) => x.name);
  const c = columnsChoice(t, names);
  // every column (as its entry says it): All, its boxes every column but what All leaves out, so Only these starts
  // from what is synced now; a list, or an entry the boxes cannot show: Only these, the boxes as columnsChoice says
  const everyColumn = c.exact && c.columns.length === 0;
  // what All leaves out: chosen, what the row's label counts (`leftOut`, so the two say the same number, issue 960);
  // else what choosing it would leave out
  const leaves = everyColumn ? leftOut(t, names).names ?? [] : t.everyColumnLeavesOut ?? [];
  const which = ticked?.which ?? (everyColumn ? "all" : "only");
  const on = ticked ?? { columns: everyColumn ? names.filter((x) => !leaves.includes(x)) : c.columns, key: c.key };
  const boxes = (field) => cols.columns.map((x) => tick(field, x, on[field].includes(x.name))).join("");
  return `<form class="pick" data-pick-form="${esc(t.table)}" autocomplete="off">` +
    (c.exact ? "" : `<p class="note replaces">Its entry in the sources file syncs ${esc(c.said)}, which these boxes cannot show: they show the columns synced now. Saving replaces the entry with the columns ticked.</p>`) +
    (t.key.length ? "" : `<fieldset><legend>Its key: the columns that tell its rows apart</legend>${boxes("key")}</fieldset>`) +
    columnsField(`The columns ${name} syncs`, cols.columns, which, on.columns, leaves) +
    `<p class="note cost">${esc(columnsCost(t, c.exact))}</p>` +
    `${sendButton("Save", "Saving…", {}, "primary small", { busy: saving, submit: true })} ${cancel}</form>`;
}

// ------------------------------------------------------------------ a table's Sync choice (issue 840)

/** Where one table's Sync choice is read when it opens (src/cli/run-server.ts tableSyncChoice): its sync now, each poll's
 *  cost on the database, and Live's checks — the database's read then, never with the state the page polls. */
export const syncPath = (table) => `api/tables/${encodeURIComponent(table)}/sync`;
/** The element a table's Sync choice opens from (in its Sync column), and its popovers' anchor: unique in the document. */
export const syncId = (table) => `sync-tables-${table}`;
/** The same control in the row's note, shown only while the Sync column has no room: its popovers' anchor then. */
export const syncNoteId = (table) => `sync-note-tables-${table}`;

/** An interval in words: 300 → "5 minutes", 3600 → "hour". */
const intervalWords = (seconds) => seconds % 86_400 === 0 ? (seconds === 86_400 ? "day" : `${seconds / 86_400} days`)
  : seconds % 3600 === 0 ? (seconds === 3600 ? "hour" : `${seconds / 3600} hours`)
  : seconds % 60 === 0 ? (seconds === 60 ? "minute" : `${seconds / 60} minutes`) : `${seconds} seconds`;
const UNIT = { s: 1, m: 60, h: 3600, d: 86_400 };
/** A sync as the sources file writes it (`off`, `poll 5m`, `replication`) in the page's words: Off, Every 5 minutes,
 *  Live (replication) — "replication" kept beside Live, the word the file and `mason add --sync` use. */
export function syncWords(value) {
  if (value === "off") return "Off";
  if (value === "replication") return "Live (replication)";
  const m = /^poll (\d+)([smhd])$/.exec(value ?? "");
  return m ? `Every ${intervalWords(Number(m[1]) * UNIT[m[2]])}` : String(value);
}
/** A table's sync now, as the run keeps it (`/api/state` `tables[].kept`, the sync's one derivation), as the file
 *  writes it, or null when the run says none (not reached yet, or a generated table). */
export function keptSync(t) {
  const k = t.kept;
  if (k?.by === "replication") return "replication";
  if (k?.by === "poll") return k.sync.mode === "off" ? "off" : `poll ${k.sync.every}`;
  return null;
}

/** `POST /api/pick`'s body for a sync chosen: only its sync, its columns and key kept (`mason add <table> --sync …`).
 *  `FOLLOW_DEFAULT` takes the table's own `sync:` off, so it follows the sync for all tables (`--sync default`). */
export const syncBody = (table, sync) => ({ table, picked: true, sync, keep: true });
/** The Sync choice's "Same as all tables": the value `/api/pick` and `mason add --sync` take for it (src/lib/table-sync.ts
 *  `FOLLOW_DEFAULT`, issue 1217). */
export const FOLLOW_DEFAULT = "default";

/**
 * WHERE AN ADDED TABLE'S SYNC COMES FROM, in the page's words (issue 1217): "all tables" when its entry has no `sync:`
 * of its own and it follows the sources file's for all tables, "this table only" when it has its own, which stays when
 * the sync for all tables changes. From `/api/state` `tables[].entry.sync` (its own, or null); null when the run does
 * not say it (a table not added, or an older run).
 */
export function syncFrom(t) {
  const own = t.entry?.sync;
  return own === undefined ? null : own === null ? "all tables" : "this table only";
}

/** A poll's interval in seconds, from its value as the file writes it (`poll 1h` → 3600), or null for no poll. */
const pollSeconds = (value) => {
  const m = /^poll (\d+)([smhd])$/.exec(value ?? "");
  return m ? Number(m[1]) * UNIT[m[2]] : null;
};

/** What Live keeps on the database, said wherever it can be chosen (issue 840). */
export const LIVE_SLOT_WORDS = "Live keeps a replication slot on your database. While Mason is not reading it (stopped or down), " +
  "the slot keeps all the WAL (your database's change log) written since, on your database's disk. It keeps it until Mason reads it again " +
  "or the slot is dropped. The slot is dropped when no table is set to Live, or by mason destroy. max_slot_wal_keep_size limits how much it can keep.";

/** A scan's length in words: 38 → "38 seconds", 150 → "3 minutes", 5400 → "1.5 hours". */
const lengthWords = (x) => x < 90 ? `${Math.round(x)} second${Math.round(x) === 1 ? "" : "s"}` : x < 5400 ? `${Math.round(x / 60)} minutes` : `${(x / 3600).toFixed(1)} hours`;
/** A scan's length as the lead says it: "under a second" for a short one (never "about 0 seconds"), else "about …". */
const scanWords = (x) => x < 1 ? "under a second" : `about ${lengthWords(x)}`;
const BASIS_WORDS = { measured: "measured at its last scheduled sync", "first-sync": "estimated from how fast its first sync read it", assumed: "a rough guess, since nothing is measured yet" };

/**
 * WHAT A SCHEDULED SYNC OF A BIG TABLE COSTS, IN THE PAGE'S WORDS, from the Sync choice's numbers (`polls[].cost`,
 * src/cli/source-edit.ts `PollLoad`): `pollCostLead`, what every interval shares, said once over the choices; and
 * `pollCostLine`, one interval's own share of the database, under it. Never the CLI's sentence and its flags.
 */
export function pollCostLead(c) {
  const l = c.polls.find((p) => p.cost)?.cost;
  if (!l) return null;
  return `${entryName(c.table)} has about ${n(l.rows)} rows. Each scheduled sync scans the whole table on your database, ` +
    `${scanWords(l.scanSeconds)} a scan (${BASIS_WORDS[l.basis] ?? "estimated"}).`;
}
export function pollCostLine(p) {
  const l = p.cost;
  if (!l) return null;
  const stretched = l.everySeconds > p.seconds * 1.01 ? `It runs every ${lengthWords(l.everySeconds)} at most, since a scan waits four times its own length. ` : "";
  return `${stretched}One connection to your database is busy ${l.busyPercent < 1 ? "less than 1" : `about ${l.busyPercent}`}% of the time.`;
}

/** What a choice asks before it is saved, or null: a poll of a big table (its cost on the database), Live with a
 *  warning (each said). `c`: `GET api/tables/<table>/sync`'s answer. */
export function syncQuestion(c, value) {
  // "Same as all tables" asks what the sync for all tables would ask, unless the table follows it already
  if (value === FOLLOW_DEFAULT) {
    const all = c.default;
    if (!all || (c.sync !== null && c.sync.from !== "entry")) return null;
    const seconds = pollSeconds(all.value);
    if (seconds !== null && c.bigRows) {
      const lead = pollCostLead(c), line = pollCostLine({ seconds, cost: all.cost });
      return { lines: lead && line ? [lead, line] : [`${entryName(c.table)} has more than 1,000,000 rows, and each scheduled sync scans it whole on your database.`],
        ask: `Scan all of ${entryName(c.table)} on your database every ${intervalWords(seconds)}, the same as all tables?`, yes: "Use the sync for all tables" };
    }
    const warned = all.value === "replication" ? c.live.checks.filter((x) => x.state === "warn") : [];
    return warned.length ? { lines: warned.map((x) => `${x.name}: ${x.detail}`), ask: `Keep ${entryName(c.table)} up to date by logical replication, the same as all tables, with ${warned.length === 1 ? "this warning" : "these warnings"}?`, yes: "Use the sync for all tables" } : null;
  }
  const poll = c.polls.find((p) => p.sync === value);
  if (poll && c.bigRows) {
    const lead = pollCostLead(c), line = pollCostLine(poll);
    return { lines: lead && line ? [lead, line] : [`${entryName(c.table)} has more than 1,000,000 rows, and each scheduled sync scans it whole on your database.`],
      ask: `Scan all of ${entryName(c.table)} on your database every ${intervalWords(poll.seconds)}?`, yes: `Poll it every ${intervalWords(poll.seconds)}` };
  }
  const warnings = value === "replication" ? c.live.checks.filter((x) => x.state === "warn") : [];
  if (warnings.length) return { lines: warnings.map((x) => `${x.name}: ${x.detail}`), ask: `Keep ${entryName(c.table)} up to date by logical replication, with ${warnings.length === 1 ? "this warning" : "these warnings"}?`, yes: "Save Live (replication)" };
  return null;
}

const CHECK_WORDS = { ok: ["ok", "ok"], warn: ["warn", "warning"], refused: ["bad", "fails"] };
const checkLine = (x) => `<li class="check">${status(CHECK_WORDS[x.state][0], CHECK_WORDS[x.state][1])} <strong>${esc(x.name)}</strong> ${esc(x.detail)}` +
  `${x.sql ? `<pre class="sql"><code>${esc(x.sql)}</code></pre>` : ""}</li>`;

/**
 * A TABLE'S SYNC CHOICE (a dialog beside its sync, `pop`): first Same as all tables (issue 1217: the sync the table
 * follows with no `sync:` of its own, `c.default`, saved as `FOLLOW_DEFAULT`), then, set on its own, Off, a poll at each preset — each saying it scans the whole
 * table at that interval, a big table's its cost —, or Live (replication), chosen only when `live.allowed` (every check
 * passes), else shown disabled with each failing check in the server's words and the SQL that fixes it; what Live keeps
 * on the database said plainly. `c`: the answer of `GET api/tables/<table>/sync` ({ table, failure } when refused, null
 * while read); `ask`: the choice whose question is asked before it is saved (`syncQuestion`), or null; `open`: whether
 * the passing checks' details is open; `picked`: the choice the person ticked (kept by the page, so a rewrite of
 * the part writes it ticked), else its sync now.
 */
export function renderSyncChoice(t, c, ask = null, open = false, picked = null, saving = false) {
  const name = entryName(t.table);
  // while its save is sent (`saving`), its Save says Saving… and Back and Cancel are held: the save is being answered
  const cancel = button("Cancel", { cancelSync: "", popClose: "" }, "small", { disabled: saving });
  if (c?.table !== t.table) return `<p class="dim">Reading ${esc(name)}'s sync and checking your database for logical replication…</p>${cancel}`;
  if ("failure" in c) return `${renderFailure(c.failure)}${cancel}`;
  if (ask !== null) {
    const q = syncQuestion(c, ask);
    return `${q.lines.map((x) => `<p class="note">${esc(x)}</p>`).join("")}<p class="asks">${esc(q.ask)}</p>` +
      `<p class="pop-actions">${sendButton(q.yes, "Saving…", { saveSync: t.table, sync: ask }, "primary small", { busy: saving })} ${button("Back", { backSync: "" }, "small", { disabled: saving })} ${cancel}</p>`;
  }
  const now = c.sync?.value ?? "off";
  // THE SYNC FOR ALL TABLES (issue 1217): "Same as all tables" is the current choice while the table has no sync: of its
  // own, and each other choice only while it is the table's own (Off then means off for this table, whatever the sync
  // for all tables is). An older run says no `default`: no such choice, and the current one is its sync now
  const all = c.default ?? null;
  const current = all !== null && c.sync?.from !== "entry" ? FOLLOW_DEFAULT : now;
  // the one ticked: what the person ticked (`picked`, kept by the page across a rewrite), else the current one
  const ticked = picked ?? current;
  const radio = (value, label, what, { disabled = false, extra = "" } = {}) =>
    `<label class="choice${disabled ? " disabled" : ""}"><input type="radio" name="sync" value="${esc(value)}"${value === ticked ? " checked" : ""}${disabled ? " disabled" : ""}> ` +
    `<span class="choice-body"><span><span class="choice-label">${esc(label)}</span>${value === current ? ` <span class="dim">(current)</span>` : ""}</span><span class="choice-what">${esc(what)}</span>${extra}</span></label>`;
  // Same as all tables, greyed out when the sync for all tables is Live and this table cannot be kept Live, with why
  const refusedLive = c.live.checks.filter((x) => x.state === "refused");
  const sameBlocked = all !== null && all.value === "replication" && !c.live.allowed && current !== FOLLOW_DEFAULT;
  const allSeconds = all === null ? null : pollSeconds(all.value);
  const allCost = all !== null && allSeconds !== null ? pollCostLine({ seconds: allSeconds, cost: all.cost }) : null;
  const same = all === null ? "" : radio(FOLLOW_DEFAULT, `Same as all tables, now ${syncWords(all.value)}`,
    "Follows the sync set for all tables at the top of the sources file. When that changes, this table changes with it.",
    { disabled: sameBlocked,
      extra: sameBlocked ? `<span class="choice-cost high">${esc(`Not available: the sync for all tables is Live, and ${name} can't be kept Live (${refusedLive.map((x) => x.name).join(", ")}). The checks below say why.`)}</span>`
        : allCost ? `<span class="choice-cost${all.cost.busyPercent >= 10 ? " high" : ""}">${esc(allCost)}</span>` : "" });
  const own = all === null ? "" : `<p class="choice-own">Or set this table on its own:</p>`;
  // a big table's cost: what every interval shares once, over the choices; each interval's own share under it
  const lead = pollCostLead(c);
  const polls = c.polls.map((p) => {
    const line = pollCostLine(p);
    return radio(p.sync, syncWords(p.sync), `Scans the whole table on your database every ${intervalWords(p.seconds)}.`,
      { extra: line ? `<span class="choice-cost${p.cost.busyPercent >= 10 ? " high" : ""}">${esc(line)}</span>` : "" });
  });
  // its sync now, written in the sources file at an interval the page does not offer: kept as a choice of its own
  const other = current === now && now.startsWith("poll ") && !c.polls.some((p) => p.sync === now)
    ? [radio(now, syncWords(now), "Scans the whole table on your database at the interval set in the sources file.")] : [];
  const refused = c.live.checks.filter((x) => x.state === "refused"), warned = c.live.checks.filter((x) => x.state === "warn"), passed = c.live.checks.filter((x) => x.state === "ok");
  const live = radio("replication", "Live (replication)", "Changes stream from your database's change log. No scans.", { disabled: !c.live.allowed });
  const checks = (refused.length ? `<p class="live-no">Live cannot be chosen: ${esc(refused.map((x) => x.name).join(", "))}.</p><ul class="checks">${refused.map(checkLine).join("")}</ul>` : "") +
    nameOfferLine(c.live.name, t.table, saving) +
    (warned.length ? `<ul class="checks">${warned.map(checkLine).join("")}</ul>` : "") +
    (passed.length ? details(`synccheck:${t.table}`, `The checks that pass (${passed.length})`, `<ul class="checks">${passed.map(checkLine).join("")}</ul>`, open) : "");
  return `<form class="pick syncpick" data-sync-form="${esc(t.table)}" autocomplete="off">` +
    `<fieldset><legend>How Mason keeps ${esc(name)} up to date after its first sync</legend>` +
    (lead ? `<p class="note poll-lead">${esc(lead)}</p>` : "") +
    `<div class="radios">${same + own + radio("off", "Off", "Synced once. After that, only when you press Sync now.") + [...polls, ...other].join("") + live}</div>` +
    `<p class="note live-slot">${esc(LIVE_SLOT_WORDS)}</p>${checks}</fieldset>` +
    `${sendButton("Save", "Saving…", {}, "primary small", { busy: saving, submit: true })} ${cancel}</form>`;
}

// ------------------------------------------------------------------ the sync for all tables (issue 1218)

/** Where the sync for all tables is read and saved (src/cli/run-server.ts `/api/sync-all`): with no `sync`, the choices
 *  (the sync now, the tables with their own, the polls offered); with one, what saving it would do to each table. */
export const syncAllPath = (o = null) => o === null ? "api/sync-all"
  : `api/sync-all?${[`sync=${encodeURIComponent(o.sync)}`, ...(o.switchOwn ? ["switchOwn=1"] : []), ...(o.big ?? []).map((t) => `big=${encodeURIComponent(t)}`)].join("&")}`;
/** `POST /api/sync-all`'s body: the sync, whether the tables with their own switch too, the big tables ticked. */
export const syncAllBody = (o) => ({ sync: o.sync, switchOwn: o.switchOwn === true, big: [...(o.big ?? [])] });
/** The control's element, and its popovers' anchor. */
export const SYNC_ALL_ID = "sync-all";
/** At most this many tables are listed by name before saving; the rest are counted (a page of 800 tables stays short). */
export const SYNC_ALL_LISTED = 50;

/** "1 table" / "3 tables". */
const tablesCount = (k) => `${n(k)} ${k === 1 ? "table" : "tables"}`;

/**
 * THE "SYNC FOR ALL TABLES" LINE, over the Added list: the sync every table follows unless its entry says its own (`/api/state`
 * `source.sync`), the button that opens its choice, and how many tables have their own. Where the page may not edit the
 * sources file, the same words with no button, dim, its title the reason. Nothing before the state says it.
 */
export function renderSyncAllLine(s, readOnly, open = false) {
  const all = s.source?.sync;
  if (!all) return "";
  const own = all.own ?? 0;
  // read-only: the words alone, dim, the reason their title (as the Sync column's), never a button that could only fail
  const ctl = readOnly !== null
    ? `<span class="syncnow dim" id="${SYNC_ALL_ID}" title="${esc(readOnly)}">${esc(syncWords(all.default))}</span>`
    : button(syncWords(all.default), { chooseSyncAll: "" }, "small link syncnow", { id: SYNC_ALL_ID, expanded: open, title: "Choose how Mason keeps every table up to date" });
  // on a read-only page nothing changes, so it says only how many have their own (never "which they keep")
  const ownWords = `${tablesCount(own)} ${own === 1 ? "has its" : "have their"} own sync${readOnly !== null ? "" : `, which ${own === 1 ? "it keeps" : "they keep"}`}.`;
  return `<p class="sync-all"><span class="sync-all-label">Sync for all tables:</span> ${ctl}` +
    `${own ? ` <span class="dim">${esc(ownWords)}</span>` : ""}</p>`;
}

/** What reading a table once costs, in the page's words: "Mason reads it once right away: a scan of the whole table on
 *  your database, about 12 seconds (a rough guess, …)." From the plan's `firstPoll` (`pollLoad`). */
const firstReadWords = (l) => l ? `Mason reads it once right away, a scan of the whole table on your database: ${scanWords(l.scanSeconds)} (${BASIS_WORDS[l.basis] ?? "estimated"}).`
  : "Mason reads it once right away, a scan of the whole table on your database.";

/** One table whose sync changes, as the list before saving says it: its name, its sync now and after, its size, and what
 *  reading it right away costs. */
function changeLine(x) {
  const size = [x.rows !== null ? `about ${n(x.rows)} rows` : "", x.bytes !== null ? bytesText(x.bytes) : ""].filter(Boolean).join(", ");
  return `<li><code class="name">${nameBreaks(x.table)}</code> ${esc(`${syncWords(x.now.value)} → ${syncWords(x.after.value)}${x.after.from === "entry" ? " for this table only" : ""}.`)}` +
    `${size ? ` <span class="dim">${esc(`${size[0].toUpperCase()}${size.slice(1)}.`)}</span>` : ""} <span class="dim">${esc(firstReadWords(x.firstPoll))}</span></li>`;
}

/**
 * THE SYNC FOR ALL TABLES' DIALOG (a popover beside its line, `pop`), in two steps:
 * - CHOOSE (`c`: `GET api/sync-all`'s choices): Off, a poll preset or Live (replication), the current one marked, and —
 *   when tables have a sync of their own — a box to switch them too, not ticked. Live is greyed out while one of the
 *   database's own checks refuses it (`c.live`), each with its reason and fix as a table's Sync choice says them, but
 *   never when it is the sync now, which stays ticked (issue 1219);
 * - REVIEW (`plan`: `GET api/sync-all?sync=…`'s answer), before anything is saved: every table whose sync changes, with
 *   its size and what reading it right away costs (each changed table is read once at once), every big table a poll
 *   would scan, each with its cost and a box: it keeps its sync unless ticked, and for Live every table that can't use
 *   it, each with its reasons and the SQL that fixes them, which keeps its sync. Save, Back or Cancel.
 * `ui`: `{ picked, switchOwn, big, step, saving }`, the page's own state of it.
 */
export function renderSyncAll(c, plan, ui = {}) {
  const { picked = null, switchOwn = false, big = [], step = "choose", saving = false } = ui;
  const cancel = button("Cancel", { cancelSyncAll: "", popClose: "" }, "small", { disabled: saving });
  if (c === null) return `<p class="dim">Reading the sync for all tables…</p>${cancel}`;
  if ("failure" in c) return `${renderFailure(c.failure)}${cancel}`;
  if (step === "review") {
    const back = button("Back", { backSyncAll: "" }, "small", { disabled: saving });
    if (plan === null) return `<p class="dim">Reading what it changes…</p><p class="pop-actions">${back} ${cancel}</p>`;
    if ("failure" in plan) return `${renderFailure(plan.failure)}<p class="pop-actions">${back} ${cancel}</p>`;
    const changed = plan.tables.filter((x) => !x.kept && x.now.value !== x.after.value);
    const bigs = plan.tables.filter((x) => x.big);
    const listed = changed.slice(0, SYNC_ALL_LISTED);
    const lead = changed.length
      ? `<p class="note">${esc(`Saving changes the sync of ${tablesCount(changed.length)}. Mason reads each of them once right away, which scans the whole table on your database.`)}</p>` +
        `<ul class="sync-all-changes">${listed.map(changeLine).join("")}</ul>` +
        (changed.length > listed.length ? `<p class="dim">${esc(`And ${n(changed.length - listed.length)} more ${changed.length - listed.length === 1 ? "table" : "tables"}.`)}</p>` : "")
      : `<p class="note">No table's sync changes now. Tables you add later follow it.</p>`;
    const bigPart = bigs.length ? `<fieldset class="sync-all-big"><legend>${esc(`${bigs.length === 1 ? "This table has" : "These tables have"} more than 1,000,000 rows`)}</legend>` +
      `<p class="note">${esc(`Each poll scans the whole table on your database. ${bigs.length === 1 ? "It keeps" : "Each keeps"} the sync it has, on its own, unless you tick it.`)}</p>` +
      bigs.map((x) => {
        const cost = x.cost ? pollCostLine({ seconds: pollSeconds(plan.sync), cost: x.cost }) : null;
        const scan = x.cost ? `About ${n(x.cost.rows)} rows, ${scanWords(x.cost.scanSeconds)} a scan (${BASIS_WORDS[x.cost.basis] ?? "estimated"}).` : "";
        return `<label class="choice"><input type="checkbox" name="big" value="${esc(x.table)}"${big.includes(x.table) ? " checked" : ""}${saving ? " disabled" : ""}> ` +
          `<span class="choice-body"><span><code class="name">${nameBreaks(x.table)}</code> <span class="dim">${esc(`now ${syncWords(x.now.value)}`)}</span></span>` +
          `${scan ? `<span class="choice-what">${esc(scan)}</span>` : ""}${cost ? `<span class="choice-cost${x.cost.busyPercent >= 10 ? " high" : ""}">${esc(`${syncWords(plan.sync)}: ${cost}`)}</span>` : ""}</span></label>`;
      }).join("") + `</fieldset>` : "";
    // LIVE (issue 1219): each table that can't use it keeps its sync, listed with its reasons and the SQL that fixes them
    const cannot = plan.tables.filter((x) => x.cannotLive);
    const cannotPart = cannot.length ? `<div class="sync-all-cannot"><p class="note">${esc(`${cannot.length === 1 ? "This table can't" : `These ${n(cannot.length)} tables can't`} use Live. ` +
      `${cannot.length === 1 ? "It keeps" : "Each keeps"} the sync it has, on its own.`)}</p>` +
      `<ul class="sync-all-changes">${cannot.slice(0, SYNC_ALL_LISTED).map((x) => `<li><code class="name">${nameBreaks(x.table)}</code> ${esc(`Keeps ${syncWords(x.now.value)}.`)}` +
        `<ul class="checks">${x.cannotLive.map(checkLine).join("")}</ul></li>`).join("")}</ul>` +
      (cannot.length > SYNC_ALL_LISTED ? `<p class="dim">${esc(`And ${n(cannot.length - SYNC_ALL_LISTED)} more ${cannot.length - SYNC_ALL_LISTED === 1 ? "table" : "tables"}.`)}</p>` : "") + `</div>` : "";
    // the database's warnings (no WAL cap), and what Live keeps on the database
    const warned = (plan.live ?? []).filter((x) => x.state === "warn");
    const livePart = plan.live ? `${warned.length ? `<ul class="checks">${warned.map(checkLine).join("")}</ul>` : ""}<p class="note live-slot">${esc(LIVE_SLOT_WORDS)}</p>` : "";
    return `<form class="pick syncpick sync-all-review" data-sync-all-review="" autocomplete="off">` +
      `<p class="asks">${esc(`Set the sync for all tables to ${syncWords(plan.sync)}?`)}</p>${lead}${bigPart}${cannotPart}${livePart}` +
      `<p class="pop-actions">${sendButton("Save", "Saving…", {}, "primary small", { busy: saving, submit: true })} ${back} ${cancel}</p></form>`;
  }
  const now = c.now.value;
  const ticked = picked ?? now;
  const radio = (value, label, what, disabled = false) => `<label class="choice${disabled ? " disabled" : ""}"><input type="radio" name="sync" value="${esc(value)}"${value === ticked ? " checked" : ""}${disabled ? " disabled" : ""}> ` +
    `<span class="choice-body"><span><span class="choice-label">${esc(label)}</span>${value === now ? ` <span class="dim">(current)</span>` : ""}</span><span class="choice-what">${esc(what)}</span></span></label>`;
  const polls = c.polls.map((p) => radio(p, syncWords(p), `Scans each table on your database every ${intervalWords(pollSeconds(p))}.`));
  // the sync now, at an interval the page does not offer: kept as a choice of its own
  const other = now.startsWith("poll ") && !c.polls.includes(now) ? [radio(now, syncWords(now), "Scans each table on your database at the interval set in the sources file.")] : [];
  const own = c.own.length ? `<label class="choice own-too"><input type="checkbox" name="switchOwn" value="1"${switchOwn ? " checked" : ""}> ` +
    `<span class="choice-body"><span class="choice-label">${esc(`Also switch the ${tablesCount(c.own.length)} with ${c.own.length === 1 ? "its" : "their"} own sync`)}</span>` +
    `<span class="choice-what">${esc(`${c.own.slice(0, 10).map(entryName).join(", ")}${c.own.length > 10 ? `, and ${n(c.own.length - 10)} more` : ""}. Left unticked, ${c.own.length === 1 ? "it keeps its" : "they keep their"} own sync.`)}</span></span></label>` : "";
  // LIVE (issue 1219): greyed out while one of the database's own checks refuses it, unless it is the sync now
  const refused = (c.live?.checks ?? []).filter((x) => x.state === "refused");
  const live = c.live ? radio("replication", "Live (replication)", "Changes stream from your database's change log. No scans.", !c.live.allowed && now !== "replication") : "";
  const liveNo = (c.live && !c.live.allowed ? `<p class="live-no">Live cannot be chosen: ${esc(refused.map((x) => x.name).join(", "))}.</p><ul class="checks">${refused.map(checkLine).join("")}</ul>` : "") +
    nameOfferLine(c.live?.name, "", false);
  return `<form class="pick syncpick sync-all-choose" data-sync-all-form="" autocomplete="off">` +
    `<fieldset><legend>How Mason keeps every table up to date after its first sync</legend>` +
    `<p class="note">Tables follow this sync unless they have their own.</p>` +
    `<div class="radios">${radio("off", "Off", "Synced once. After that, only when you press Sync now.") + [...polls, ...other].join("") + live}</div>` +
    `${c.live ? `<p class="note live-slot">${esc(LIVE_SLOT_WORDS)}</p>${liveNo}` : ""}${own}</fieldset>` +
    `${button("Review changes", {}, "primary small", { submit: true })} ${cancel}</form>`;
}

/** What saving the sync for all tables did, said beside its line: the sync now, and how many tables' sync changed. */
export function renderSyncAllSaved(b) {
  const changed = b.tables.filter((x) => !x.kept && x.now.value !== x.after.value).length;
  const head = b.already ? `Nothing changed: the sync for all tables is ${syncWords(b.sync)} already.` : `Saved the sync for all tables: ${syncWords(b.sync)}.`;
  const kept = b.tables.filter((x) => x.kept && x.big).length;
  const noLive = b.tables.filter((x) => x.cannotLive).length;
  const notes = b.already ? [] : [changed ? `The sync of ${tablesCount(changed)} changed. Mason reads each of them once now.` : "No table's sync changed. Tables you add later follow it.",
    ...(kept ? [`${tablesCount(kept)} with more than 1,000,000 rows kept ${kept === 1 ? "its" : "their"} sync, on ${kept === 1 ? "its" : "their"} own.`] : []),
    ...(noLive ? [`${tablesCount(noLive)} that can't use Live kept ${noLive === 1 ? "its" : "their"} sync, on ${noLive === 1 ? "its" : "their"} own.`] : [])];
  return `<div class="done"><p class="headline">${esc(head)}</p>${notes.map((x) => `<p class="note">${esc(x)}</p>`).join("")}` +
    `${button("Dismiss", { dismissSyncAll: "", popClose: "" }, "small")}</div>`;
}

// ------------------------------------------------------------------ naming the publication (issue 1247)

/** Where the publication is read and named (src/cli/run-server.ts `/api/publication`): with no name, the database's
 *  publications and the SQL that makes one; with a name, that one checked against the added tables. */
export const publicationPath = (name = null) => name === null ? "api/publication" : `api/publication?name=${encodeURIComponent(name)}`;
/** The popover's anchor: the table's Sync control it was opened from, or the sync for all tables' (`from` ""). */
const pubAnchor = (from) => from === "" ? { anchor: SYNC_ALL_ID, orAnchor: "" } : { anchor: syncId(from), orAnchor: syncNoteId(from) };

/**
 * THE OFFER TO NAME A PUBLICATION, under Live's checks (`live.name`, src/cli/run-server.ts `nameOffer`): where a
 * publication is what keeps Live from being chosen. Allowed, a button that opens the dialog (`from`: the table, or ""
 * for all tables); not allowed here, why and what to change, in the server's words. Nothing when the server says none.
 */
export function nameOfferLine(name, from, saving = false) {
  if (!name) return "";
  if (!name.allowed) return `<p class="note name-pub">${esc(`You can't name a publication here: ${name.message}. ${upFirst(name.fix)}.`)}</p>`;
  return `<p class="note name-pub">${esc("Live needs a publication that carries the tables. If the tables' owner made one, you can name it here.")} ` +
    `${button("Name a publication…", { namePublication: from }, "small", { disabled: saving })}</p>`;
}

/** What a publication publishes, in words: "insert, update and delete". */
const upFirst = (t) => `${t.charAt(0).toUpperCase()}${t.slice(1)}`;
const publishWords = (p) => p.length === 0 ? "nothing" : p.length === 1 ? p[0] : `${p.slice(0, -1).join(", ")} and ${p[p.length - 1]}`;

/** One table and the SQL its owner runs, as a list item. */
const sqlItem = (head, problem, sql) => `<li class="check">${status("bad", "fails")} <strong>${esc(head)}</strong> ${esc(problem)}` +
  `${sql ? `<pre class="sql"><code>${esc(sql)}</code></pre>` : ""}</li>`;

/** A publication checked against the added tables (`check`: `GET api/publication?name=…`'s), in the page's words. */
export function publicationCheckHtml(check) {
  if (check.refused !== null) {
    const lead = check.exists ? `${check.name} can't be used as it is: ${check.refused.problem}.` : `${check.name} doesn't exist on your database yet.`;
    const how = check.refused.sql ? (check.exists ? "Run this as the tables' owner, on the primary:" : "To make it, run this as the tables' owner, on the primary:") : "";
    return `<p class="note">${esc(lead)}</p>${how ? `<p class="note">${esc(how)}</p><pre class="sql"><code>${esc(check.refused.sql)}</code></pre>` : ""}`;
  }
  const all = check.carries.length + check.lacks.length;
  const lead = check.lacks.length === 0 ? `${check.name} carries all ${tablesCount(all)} added.`
    : `${check.name} carries ${n(check.carries.length)} of the ${tablesCount(all)} added. Live can't read ${check.lacks.length === 1 ? "this one" : "these"} until its owner adds ${check.lacks.length === 1 ? "it" : "them"}:`;
  return `<p class="note">${esc(lead)}</p>` + (check.lacks.length ? `<ul class="checks">${check.lacks.map((x) => sqlItem(entryName(x.table), x.problem, x.sql)).join("")}</ul>` : "");
}

/** What naming it costs where tables stream already (`switch`): the slot made again, each table read once whole. */
function switchHtml(sw) {
  if (!sw) return "";
  return `<p class="note">${esc("Some tables are Live already, through another publication. Saving makes the replication slot again, and Mason reads each of these tables once, whole, on your database:")}</p>` +
    `<ul class="sync-all-changes">${sw.tables.map((x) => {
      const size = [x.rows !== null ? `about ${n(x.rows)} rows` : "", x.bytes !== null ? bytesText(x.bytes) : ""].filter(Boolean).join(", ");
      return `<li><code class="name">${nameBreaks(x.table)}</code>${size ? ` <span class="dim">${esc(`${size[0].toUpperCase()}${size.slice(1)}.`)}</span>` : ""}</li>`;
    }).join("")}</ul>`;
}

/**
 * THE DIALOG THAT NAMES A PUBLICATION (issue 1247; a popover where the Sync choice was), in two steps:
 * - CHOOSE (`o`: `GET api/publication`'s answer): the database's publications, each with whether it is for all tables or
 *   how many of the added tables it carries, and what it publishes; or another name, typed, for one about to be made;
 *   and the SQL that makes one for the added tables, which the tables' owner runs on the primary;
 * - REVIEW (`review`: `GET api/publication?name=…`'s answer): that name checked against the added tables, each table it
 *   lacks with the SQL that adds it, and what naming it costs where tables are Live already. Save, Back or Cancel.
 * Nothing is checked here: the server holds the name to its rules and says why it refuses one.
 * `ui`: `{ step, picked, typed, saving }`, the page's own state of it.
 */
export function renderNamePublication(o, review, ui = {}) {
  const { step = "choose", picked = null, typed = "", saving = false } = ui;
  const cancel = button("Cancel", { cancelPublication: "", popClose: "" }, "small", { disabled: saving });
  if (o === null) return `<p class="dim">Reading your database's publications…</p>${cancel}`;
  if ("failure" in o) return `${renderFailure(o.failure)}${cancel}`;
  if (!o.naming.allowed) return `<p class="note">${esc(`You can't name a publication here: ${o.naming.message}. ${upFirst(o.naming.fix)}.`)}</p>${cancel}`;
  if (step === "review") {
    const back = button("Back", { backPublication: "" }, "small", { disabled: saving });
    if (review === null) return `<p class="dim">Checking the publication…</p><p class="pop-actions">${back} ${cancel}</p>`;
    if ("failure" in review) return `${renderFailure(review.failure)}<p class="pop-actions">${back} ${cancel}</p>`;
    return `<form class="pick syncpick pub-review" data-pub-review="" autocomplete="off">` +
      `<p class="asks">${esc(`Name ${review.name} in the sources file?`)}</p>${publicationCheckHtml(review.check)}${switchHtml(review.switch)}` +
      `<p class="note">${esc("Mason reads the publication it is given as it is. It never changes it.")}</p>` +
      `<p class="pop-actions">${sendButton("Save", "Saving…", {}, "primary small", { busy: saving, submit: true })} ${back} ${cancel}</p></form>`;
  }
  const total = o.tables.length;
  const ticked = picked ?? (o.now !== null && o.publications.some((p) => p.name === o.now.name) ? o.now.name : o.publications[0]?.name ?? "");
  const radio = (value, label, what) => `<label class="choice"><input type="radio" name="pub" value="${esc(value)}"${value === ticked ? " checked" : ""}> ` +
    `<span class="choice-body"><span><span class="choice-label">${esc(label)}</span>${o.now !== null && value === o.now.name ? ` <span class="dim">(current)</span>` : ""}</span>${what}</span></label>`;
  const pubs = o.publications.map((p) => radio(p.name, p.name,
    `<span class="choice-what">${esc(`${p.allTables ? "For all tables." : `Carries ${n(p.carries.length)} of the ${tablesCount(total)} added.`} Publishes ${publishWords(p.publish)}.`)}</span>` +
    (p.publishesChanges ? "" : `<span class="choice-cost high">${esc("Live needs insert, update and delete.")}</span>`)));
  const other = radio("", "Another name", `<span class="choice-what">${esc("For a publication the tables' owner is about to make.")}</span>` +
    `<input type="text" name="typed" class="pub-typed" value="${esc(typed)}" aria-label="The publication's name" spellcheck="false">`);
  const create = o.create.sql ? `<p class="note">${esc(`To make one for the added tables, run this as their owner, on the primary. Then name it here.`)}</p>` +
    `<pre class="sql"><code>${esc(o.create.sql)}</code></pre>` : "";
  return `<form class="pick syncpick pub-choose" data-pub-form="" autocomplete="off">` +
    `<fieldset><legend>The publication Live reads</legend>` +
    `<p class="note">${esc("Choose a publication the tables' owner made, or name one they are about to make.")}</p>` +
    `${o.publications.length ? "" : `<p class="dim">${esc("Your database has no publication yet.")}</p>`}` +
    `<div class="radios">${pubs.join("")}${other}</div>${create}</fieldset>` +
    `${button("Review", {}, "primary small", { submit: true })} ${cancel}</form>`;
}

/** What saving the name did, beside the control it was opened from: the name saved, then the publication checked again. */
export function renderPublicationSaved(b) {
  const head = b.saved.already ? `Nothing changed: the sources file names ${b.saved.publication} already.` : `Saved: Live reads publication ${b.saved.publication}.`;
  return `<div class="done"><p class="headline">${esc(head)}</p>${publicationCheckHtml(b.check)}${switchHtml(b.switch)}` +
    `${button("Dismiss", { dismissPublication: "", popClose: "" }, "small")}</div>`;
}

/** The cards over the list: the tables added of all, those synced, those failed and the copies' rows (`/api/state`
 *  `totals`, which `mason status --json` also carries); none before the state, or with no table to count. */
export function renderTablesCards(s) {
  const t = s.totals;
  if (!t || !s.tables.length) return "";
  const added = s.tables.filter((x) => x.added).length;
  return cards([
    card("Tables added", `${n(added)} of ${n(s.tables.length)}`, "in the database"),
    card("Synced", n(t.copied), `of ${n(added)} added${copyingCount(s) ? `, ${n(copyingCount(s))} syncing` : ""}`),
    card("Failed", n(t.failed), `of ${n(added)} added`, "", t.failed ? "bad" : ""),
    card("Rows", n(t.rows), "in the synced tables"),
  ]);
}

/** Why a synced table is being measured, in plain words, by the run's reason (src/duck/usage.ts `UnsizedWhy`). */
export const MEASURING = {
  "written-since": "Data was written to disk since sizes were last measured, and this table's rows may be in it. Sizes are measured every 10 minutes.",
  "synced-since": "Synced since sizes were last measured. Sizes are measured every 10 minutes.",
  "not-measured-yet": "Not measured since Mason started. Sizes are first measured a minute after it starts.",
};

/**
 * WHAT AN ADDED TABLE'S SIZE CELL SAYS (issue 883), `{ text, title }`, from `/api/usage` (`sizes`: its `copySizes` and
 * `unsized`, the run's one rule, src/duck/usage.ts `unsizedTables`) and the table's state: its size when measured; else
 * the run's why — `< 3 MiB` (its rows all in the write-ahead log, the log's size rounded up the limit) or `Measuring…`
 * (its rows written to disk, or the table synced, since the last measure, or none since Mason started: `MEASURING`, by
 * the run's reason), each as `mason usage` writes it (`unsizedCell`, held equal by the tests); else, a table whose first
 * sync is done since the sizes were read (they are read once a minute, the state every poll) `Measuring…` too, synced
 * since; else, its first sync not done, nothing. Sizes not read yet, or not readable (said under the list): nothing.
 */
export function sizeCellOf(sizes) {
  const read = sizes && !("failure" in sizes);
  const sizeOf = new Map(read ? sizes.copySizes.map((c) => [c.table, c.bytes]) : []);
  const whyOf = new Map(read ? (sizes.unsized ?? []).map((u) => [u.table, u]) : []);
  const measuring = (why) => ({ text: "Measuring…", title: MEASURING[why] ?? MEASURING["synced-since"] });
  return (t) => {
    if (!read) return { text: "", title: "" };
    if (sizeOf.has(t.table)) return { text: bytesText(sizeOf.get(t.table)), title: "" };
    const u = whyOf.get(t.table);
    if (u?.why === "in-log" && u.underBytes != null) {
      const limit = `${n(Math.round(u.underBytes / 1024 ** 2))} MiB`;
      return { text: `< ${limit}`, title: `Under ${limit}. Its rows aren't in the main file yet, so it can't be measured exactly.` };
    }
    // the run's reason; a table it has not said yet (its first sync done after the sizes were read) was synced since
    if (u) return measuring(u.why);
    if (t.copy?.phase === "done") return measuring("synced-since");
    return { text: "", title: "No size until its first sync is done." };
  };
}

/**
 * THE DATABASE'S TABLES from `/api/state` `tables` (`mason tables --json`'s list), in TWO tables, each in a card under its
 * heading and count: Added, then Not added (`inLayout`). A row each — its
 * name in mono, its state as a dot and the word (an added table's sync: Synced / Syncing / Failed / Waiting, else Not
 * added), its rows, its key, an added table's last sync as its age (the UTC time in a title), how long it took and the
 * copy's own size (`ui.sizes`: `/api/usage`'s body or `{ failure }`), its stream state in replication mode, and a note —
 * its error as a red line (the whole error in a details, `ui.open(key)` whether it is open), or why it cannot be added as
 * it is (`tableFacts`, as `mason tables` prints it). What can be done: Sync and Remove (asking first, `ui.removing`) for an
 * added table; Add (every column, as `mason add <table>`) and Columns… (the form) for one not added; Name its key… for
 * one with no primary key; an added table's columns in a few words on its note (`columnsSummary`), which open its column
 * form (`columnsForm`; `ui.savingColumns` the table whose save is asked). `ui.choosing` is the table whose form is open (`ui.ticked` its boxes ticked: { columns, key };
 * `ui.columns` its columns as read when it opened: { table, columns } | { table, failure }, null while read);
 * `ui.outcome` what the last add or remove answered ({ table, added } | { table, removed } | { table, failure }) and
 * `ui.synced` what the last sync did, each a popover beside its table's actions, up until it is dismissed (its Dismiss,
 * Escape, or the next action's answer or question in its place); `ui.syncing` the tables whose sync is asked. Sync now
 * is offered disabled while the table's `syncRefusal` (`/api/state`: why `mason sync` of it is refused now, the sync's
 * one check) is set, that reason its title, in the same room; `ui.filter` the
 * search box's text, over both lists, and `ui.failed` Failed only (the failed tables alone; Not added is not written);
 * `ui.order` the lists as they were last laid out (`layoutOf`'s; none: laid out from `s`).
 */
export function renderTables(s, ui = {}) {
  const { removing = null, choosing = null, columns = null, outcome = null, ticked = null, filter = "", failed = false, sizes, syncing = [], adding = [], shares = new Map(), before = new Map(), synced = null, open = () => false, limit = TABLE_ROWS, order = null,
    syncOpen = null, syncChoice = null, syncAsk = null, syncPicked = null, savingColumns = null, sending = () => false, syncAll = null, pubName = null } = ui;
  const now = ui.now ?? Date.now();
  // WHETHER A ROW'S ACTION IS BEING SENT (`ctx.sending`, by its key: `add:`, `sync:`, `columns:`, `remove:`, `syncsave:`
  // and the table), so its control says so, disabled, in its room; `adding`, `syncing` and `savingColumns` say the same
  const busy = (kind, table) => sending(`${kind}:${table}`) || (kind === "add" && adding.includes(table)) || (kind === "sync" && syncing.includes(table))
    || (kind === "columns" && savingColumns === table);
  if (!s.tables.length) return empty(`${s.source.database} has no table this user can read.`);
  // why the page changes nothing (MASON_UI_READ_ONLY=1: not even a Sync), or null — null when its tables are still its
  // own (MASON_UI_READ_ONLY_ALLOW=tables)
  const viewOnly = tablesReadOnly(s);
  // why no table can be added or removed from here (that, or a server's sources file this run cannot write), or null
  const readOnly = viewOnly ?? s.sourcesReadOnly ?? null;
  const stream = s.stream ? new Map(streamRows(s.stream, now).tables) : null;
  // NINE NARROW COLUMNS OF FIXED WIDTHS, NOTHING LONG IN A CELL, AND NOTHING A CLICK INSERTS: a table's state is its word
  // over its copy's bar (a line kept for it when it has none); its columns and its sync are the buttons that open its
  // column form and its Sync choice (issue 1110); its last sync an age over how long it took; whatever is said at
  // length — the words `mason wait` prints, an error, why it cannot be added, its stream state — is ITS NOTE, a line of
  // its own under the row, across every column, written for every row (empty when it says nothing), so a note that
  // comes or goes moves no row. A question (Remove), a form (Columns…) and what an action answered are POPOVERS beside
  // the button that asked (`pop`), written after the table: a click moves no other row and no column
  // (`table-layout: fixed`, the stylesheet's widths by the header's classes; a button whose label changes keeps its room).
  // NOT ADDED HAS SEVEN: no Columns and no Sync, which are always empty there and took room from the name (the owner,
  // issue 1110). A table added from it keeps its row there until the lists are laid out again: its two buttons are in its
  // note meanwhile (`.not-added`, app.css), so they can still be pressed.
  const HEAD = [["Table", "name"], ["State", "state"], ["Rows", "num rows"], ["Key", "key"], ["Columns", "cols"], ["Sync", "sync"], ["Last sync", "num last"], ["Size", "num size"], ["", "act"]];
  const headOf = (notAdded) => notAdded ? HEAD.filter(([, c]) => c !== "cols" && c !== "sync") : HEAD;
  const sizeCell = sizeCellOf(sizes);
  const under = (html, cls, notAdded) => `<tr class="under${cls ? ` ${cls}` : ""}"><td colspan="${headOf(notAdded).length}"><div class="under-body">${html}</div></td></tr>`;
  const cell = (v, cls = "", title = "") => `<td${cls ? ` class="${cls}"` : ""}${title ? ` title="${esc(title)}"` : ""}>${esc(v)}</td>`;
  // the popovers of the rows written, in their order: after the table, each anchored to its row's actions
  const pops = [];
  const line = (t, notAdded = false) => {
    const f = tableFacts(t);
    const name = entryName(t.table);
    const y = t.sync;
    // an add being sent of a table not added (its Add, or its Columns… form's): Adding…
    const adding_ = !t.added && busy("add", t.table);
    const removing_ = busy("remove", t.table);
    const asking = removing === t.table;
    const anchor = actId("tables", t.table);
    // Synced ✓ for what this page's sync did alone: never for a refusal, nor a sync already running (`busy`)
    const syncedNow = synced?.table === t.table && "synced" in synced;
    // A SYNC BY HAND OF IT RUNNING: asked here and not answered yet, or started (here, in another tab, by mason sync) and
    // not ended — `/api/state` `syncByHand`, so a page opened mid-sync says it too (issue 1007). The run's own sync state
    // says "syncing" only for a first sync or a read again whole, never for a sync by hand (a poll), so its Sync button
    // says Syncing… and its State says Syncing, as Adding… does for an add
    const syncingNow = t.added && !adding_ && (busy("sync", t.table) || t.syncByHand?.state === "syncing");
    // why mason sync of it is refused now (its first sync not finished or failed, being read again, being caught up), or
    // null: the server's words, from the check the sync refuses with — never derived here (absent from an older run: offered)
    const syncRefused = t.syncRefusal ?? null;
    const act = t.added
      // Sync now → Syncing… → Synced ✓ in the one room (ROOMS.sync), so the actions never move
      // View events: its sync events, on Observability › Sync events (a link: it goes to another page)
      ? `<a class="btn small" href="${esc(syncsHref(t.table))}">View events</a> ` +
        (viewOnly ? "" : syncingNow ? button("Syncing…", { syncTable: t.table }, "small", { room: ROOMS.sync, busy: true }) : button(syncedNow ? "Synced ✓" : "Sync now", syncRefused === null ? { syncTable: t.table } : {}, "small", { room: ROOMS.sync, disabled: syncRefused !== null, title: syncRefused ?? "" })) + " " +
        // while it asks, Remove stays where it was, held down: the question beside it answers it
        (readOnly ? "" : asking ? button("Remove", {}, "danger small", { disabled: true, expanded: true }) : button("Remove", { removeTable: t.table }, "danger small"))
      // a sources file this run cannot write (`s.sourcesReadOnly`, a server's): no control that could only fail
      : readOnly ? ""
      : t.reason === null
        // Add → Adding… in the room of both; Columns… stays where it is, held while the add is sent
        ? `${sendButton("Add", "Adding…", { addTable: t.table }, "primary small", { busy: adding_ })} ${choosing === t.table || adding_ ? button("Columns…", {}, "small", { disabled: true, expanded: choosing === t.table }) : button("Columns…", { choose: t.table }, "small")}`
        : t.key.length ? "" : choosing === t.table ? button("Name its key…", {}, "small", { disabled: true, expanded: true }) : button("Name its key…", { choose: t.table }, "small");
    // a failed copy's rows so far are none: the copy it serves meanwhile is said by its error and mason status
    const rows = t.added && t.copy && t.copy.phase !== "failed" ? n(t.copy.rowsCopied) : f.size;
    // its size, or why it has none (`sizeCellOf`): an added table's alone
    // a table not added: about how much its synced data would take, every column, as the run estimated it when it read
    // the catalog (`/api/state` `estimateBytes`, mason tables' "synced, about … on disk"), before it is added
    const size = t.added ? sizeCell(t) : typeof t.estimateBytes === "number" ? estimateCell(t.estimateBytes) : null;
    // EVERY ADDED TABLE HAS ITS BAR, as `mason status` and `mason wait` print one for each (src/cli/commands.ts
    // `tableLines`): full at 100% once copied, red when its copy failed, amber when it is not kept current, moving while
    // it copies, the indeterminate shimmer while it waits — the Overview's renderer (`copyBar`), its words the line's;
    // a table with none keeps its line, empty, so the row is as tall either way
    const l = t.added && !adding_ ? tableLine(t, now) : null;
    // a sync by hand with no total known yet (`syncProgress.share` null) has no bar: its note says the rows and the time
    // (issue 1173), never the full bar of the sync before it
    const bar = l && l.fraction !== null ? `<span class="copyline t-${l.state}">${copyBar(t.table, l, shares.get(t.table) ?? l.fraction, before.get(t.table))}</span>` : `<span class="copyline none" aria-hidden="true"></span>`;
    // while a sync by hand of it runs (`syncingNow`), its State says so
    const state = adding_ ? status("warn", "Adding…") : syncingNow ? status("warn", SYNC_WORDS.syncing)
      : t.added ? (y ? status(undefined, SYNC_WORDS[y.state]) : "") : status("unknown", "Not added");
    const took = t.added && y?.syncSeconds != null ? `<span class="took" title="${esc(tookTitle(y))}">took ${esc(tookText(y))}</span>` : "";
    const last = t.added && y?.syncedAt && y?.ageSeconds != null
      ? `<td class="num last"><span title="${esc(`${utcText(y.syncedAt)} UTC`)}">${esc(`${duration(y.ageSeconds)} ago`)}</span>${took}</td>` : `<td class="num last">${took}</td>`;
    // ITS SYNC, in its Sync column: what the run keeps it by now, and — where the page may edit the sources file — the
    // button that opens its Sync choice (a dialog beside it); read-only, the words alone, the reason their title. In
    // the column the header says Sync, so the words alone ("Off"); in the note, where the column gave way, "Sync: Off"
    const keptNow = keptSync(t);
    const syncText = keptNow === null ? null : syncWords(keptNow);
    // where it comes from (issue 1217): "all tables" or "this table only" — in the column a line of its own under the words,
    // a comma before it said to a screen reader alone; in the note after a comma (the review of PR 1224: no brackets
    // beside "Live (replication)", and short enough to keep a row two lines tall)
    // (no brackets: "Live (replication)" has its own)
    const from = syncText === null ? null : syncFrom(t);
    const syncCtl = (inNote) => {
      // read-only, a sync the run does not say is not shown: there is no button to label
      if (!t.added || adding_ || (readOnly !== null && syncText === null)) return "";
      const words = inNote ? (syncText === null ? "Sync…" : `Sync: ${syncText}`) : syncText ?? "Choose…";
      const label = `${esc(words)}${from === null ? "" : inNote ? `<span class="sync-from">, ${esc(from)}</span>` : `<span class="sync-from"><span class="sr">, </span>${esc(from)}</span>`}`;
      return readOnly !== null ? `<span class="syncnow dim" title="${esc(readOnly)}">${label}</span>`
        : `<button type="button" class="small link syncnow" id="${esc(inNote ? syncNoteId(t.table) : syncId(t.table))}" data-choose-sync="${esc(t.table)}"${syncOpen === t.table ? ` aria-expanded="true"` : ""} title="${esc(`Choose how Mason keeps ${name} current`)}">${label}</button>`;
    };
    // ITS COLUMNS, in its Columns column: which it syncs in a few words (`columnsSummary`), the button that opens its
    // column form where the page may edit the sources file; read-only, the words alone
    const summary = t.added && !adding_ ? columnsSummary(t) : null;
    const colsCtl = (inNote) => summary === null ? ""
      : readOnly !== null ? `<span class="syncnow dim" title="${esc(summary.title)}">${esc(summary.text)}</span>`
      : `<button type="button" class="small link syncnow" id="${esc(inNote ? columnsNoteId(t.table) : columnsId(t.table))}" data-choose="${esc(t.table)}"${choosing === t.table ? ` aria-expanded="true"` : ""} title="${esc(`${summary.title}. Choose which columns Mason syncs`)}">${esc(summary.text)}</button>`;
    // a popover of its sync or its columns is anchored to the control in the column, or, where the column gave way, to the
    // same control in the note (`orAnchor`: placePops takes the one shown)
    const syncAnchor = { anchor: syncId(t.table), orAnchor: syncNoteId(t.table) };
    const colsAnchor = { anchor: columnsId(t.table), orAnchor: columnsNoteId(t.table) };
    if (syncOpen === t.table && t.added && readOnly === null) {
      pops.push(pop(syncAnchor.anchor, renderSyncChoice(t, syncChoice, syncAsk, open(`synccheck:${t.table}`), syncPicked, busy("syncsave", t.table)), { kind: "dialog", label: `Sync ${name}`, orAnchor: syncAnchor.orAnchor }));
    }
    // what is said at length, its note under the row: the words the CLI prints after a bar that is not full and current,
    // an error (its first line; the whole in a details), why it cannot be added as it is, its stream state (replication mode)
    const said_ = adding_ ? `<span class="dim">adding it…</span>`
      : t.added ? [
        l && l.state !== "done" && (!t.error || l.state === "syncing") ? `<span class="what-copy t-${l.state}">${esc(l.what)}</span>` : "",
        t.error ? `<span class="err">${esc(firstLine(t.error))}</span>${t.error.includes("\n") ? details(`error:${t.table}`, "the whole error", `<pre>${esc(t.error)}</pre>`, open(`error:${t.table}`)) : ""}` : "",
        stream && stream.get(t.table) ? `<span class="stream dim">Stream: ${esc(stream.get(t.table))}</span>` : "",
      ].filter(Boolean).join("")
      : f.state ? `<span class="dim">${esc(f.state)}</span>` : "";
    // A COLUMN THE LIST'S CARD HAS NO ROOM FOR (app.css: Key, then Size, Last sync, Rows, Columns and Sync give way to
    // the name) says its fact here, in the note, in the columns' order: each `.fold` is shown only while its column is
    // hidden. A fact's words are the stylesheet's (`data-fold`, drawn by `::before`), so the row's text is its cells'
    // alone wherever every column is shown. Columns and Sync are controls, so their fold is the control itself, with an
    // id of its own: the one shown is the one a person presses, and the one their popovers are anchored to
    const sizeText = size?.text ? `size ${size.text}` : "";
    const lastText = t.added && y?.syncedAt && y?.ageSeconds != null ? `last sync ${duration(y.ageSeconds)} ago${y.syncSeconds != null ? `, took ${tookText(y)}` : ""}`
      : t.added && y?.syncSeconds != null ? `took ${tookText(y)}` : "";
    const folds = [["rows", t.added && t.copy && t.copy.phase !== "failed" ? `${rows} rows` : rows], ["key", f.key], ["cols", colsCtl(true), true], ["sync", syncCtl(true), true], ["last", lastText], ["size", sizeText]]
      .filter(([, x]) => x).map(([c, x, html]) => html ? `<span class="fold f-${c}">${x}</span>` : `<span class="fold f-${c}" data-fold="${esc(x)}"></span>`).join("");
    const note = under(folds + said_, "note", notAdded);
    if (asking) {
      pops.push(pop(anchor, `<p class="confirm">Remove ${esc(name)}? Mason will stop syncing it and delete its synced data.</p>` +
        // while it is sent, the question stays: its button says Removing…, and Cancel is held
        `<p class="pop-actions">${sendButton(`Remove ${name}`, "Removing…", { confirmRemoveTable: t.table }, "danger small", { busy: removing_ })} ${button("Cancel", { cancelRemoveTable: "", popClose: "" }, "small", { disabled: removing_ })}</p>`, { kind: "dialog", label: `Remove ${name}?` }));
    }
    // a refused add with its form open: the refusal is said in the form's popover, over the boxes as they were ticked
    // a table not added: Columns… (Add with its columns); an added one: its columns' summary (its column form)
    const formOpen = choosing === t.table && (!t.added || (summary !== null && readOnly === null));
    const formAnchor = t.added ? colsAnchor : { anchor, orAnchor: "" };
    const refusedHere = outcome?.table === t.table && "failure" in outcome;
    if (formOpen) {
      pops.push(pop(formAnchor.anchor, (refusedHere ? renderFailure(outcome.failure) + anywayActions(t, outcome, busy, false) : "") + (t.added ? columnsForm(t, columns, ticked, busy("columns", t.table)) : pickForm(t, columns, ticked, adding_)),
        { kind: "dialog", label: t.added ? `The columns ${name} syncs` : `Add ${name}`, orAnchor: formAnchor.orAnchor }));
    }
    if (outcome?.table === t.table && !(formOpen && refusedHere)) {
      // a sync saved (or refused) is said beside the sync it changed; an add or a remove beside the row's actions
      // a column form saved, beside its columns' summary
      const at = outcome.at === "sync" && t.added && readOnly === null ? syncAnchor : outcome.at === "columns" && t.added && summary !== null && readOnly === null ? colsAnchor : { anchor, orAnchor: "" };
      pops.push(pop(at.anchor, "failure" in outcome ? `${renderFailure(outcome.failure)}${outcome.anyway ? anywayActions(t, outcome, busy, true) : `<p class="pop-actions">${button("Dismiss", { dismissOutcome: "", popClose: "" }, "small")}</p>`}`
        : "added" in outcome ? renderTableAdded(outcome.added, outcome.at ?? false) : renderTablesRemoved(outcome.removed), { orAnchor: at.orAnchor }));
    }
    if (synced?.table === t.table) {
      pops.push(pop(anchor, "failure" in synced ? `${renderFailure(synced.failure)}${button("Dismiss", { dismissSynced: "", popClose: "" }, "small")}` : "busy" in synced ? renderBusy(synced.busy) : renderSynced(synced.synced, t.table, s, synced.picked ?? [t.table])));
    }
    return `<tr class="${t.added ? `c-added s-${y?.state ?? "unknown"}` : t.reason ? "c-cannot" : "c-not"}${said_ ? " has-note" : ""}"><th scope="row" class="name"><code class="name" title="${esc(t.table)}">${nameBreaks(t.table)}</code></th>` +
      `<td class="state">${state}${bar}</td>${cell(rows, "num rows", rows)}${cell(f.key, "mono key", f.key)}` +
      `${notAdded ? "" : `<td class="cols">${colsCtl(false)}</td><td class="sync">${syncCtl(false)}</td>`}${last}` +
      `${size ? cell(size.text, "num size", size.title) : cell("", "num size")}` +
      `<td class="act" id="${esc(anchor)}">${act}</td></tr>` + note;
  };
  const added = s.tables.filter((t) => t.added).length;
  // a refusal for a table the list does not have (dropped since the run read the catalog): a popover under the search
  // box (index.html's), never a line above the list that pushes it down
  const stray = outcome !== null && "failure" in outcome && !s.tables.some((t) => t.table === outcome.table) ? failurePop("tables-filter", outcome.failure, { dismissOutcome: "" }) : "";
  const term = filter.trim();
  // the search box's text, over both lists, and Failed only: the tables that pass (the one a form or a confirm is open
  // on stays, whatever they say)
  const held_ = (t) => t.table === choosing || t.table === removing;
  const passes = (t) => (!failed || failedTable(t)) && nameMatches(t.table, filter);
  const laid = inLayout(s.tables, order);
  const addedShown = laid.added.filter((t) => passes(t) || held_(t));
  // Failed only: no table not added is listed (none of them can fail)
  const otherShown = laid.other.filter((t) => (!failed && passes(t)) || held_(t));
  const shown = addedShown.length + otherShown.length;
  // at most `limit` rows written across both lists, Added's first (the one a form or a confirm is open on always): a
  // database of 800 tables costs 100 rows
  const addedWritten = addedShown.filter((t, i) => i < limit || held_(t));
  const otherWritten = otherShown.filter((t, i) => addedShown.length + i < limit || held_(t));
  const matching = term ? `<p class="count dim">${n(shown)} with “${esc(term)}” in the name</p>` : "";
  const sizesFailed = added && sizes && "failure" in sizes ? `<p class="count">The synced tables' sizes could not be read: ${esc(firstLine(sizes.failure.message))}.</p>` : "";
  const thead = (notAdded) => `<thead><tr>${headOf(notAdded).map(([h, c]) => `<th scope="col"${c ? ` class="${c}"` : ""}>${h}</th>`).join("")}</tr></thead>`;
  // `line` writes each row's popovers into `pops` as it goes: Added's rows first, in the order they are written
  const list = (rows, notAdded = false) => listTable(notAdded ? "catalog not-added" : "catalog", `${thead(notAdded)}<tbody>${rows.map((t) => line(t, notAdded)).join("")}</tbody>`);
  const heading = (title, count) => `<h3 class="list-h">${esc(title)} <span class="dim">(${n(count)})</span></h3>`;
  const addedNone = added === 0 ? empty(readOnly === null ? "No table added yet. Add one from the list below." : "No table added yet. The tables to sync are set in the sources file.")
    : failed ? `<p class="dim">No failed table${term ? `'s name has “${esc(term)}”` : ""}.</p>`
    : `<p class="dim">No added table's name has “${esc(term)}”.</p>`;
  const addedHtml = heading("Added", addedShown.length) + (addedWritten.length ? list(addedWritten) : addedNone);
  // Not added: not under Failed only, and not while every row it would write is past the limit (Show more writes them)
  const otherNone = laid.other.length === 0 ? `<p class="dim">Every table in the database is added.</p>`
    : `<p class="dim">No table that is not added has “${esc(term)}” in its name.</p>`;
  const otherHtml = failed && !otherShown.length || otherShown.length && !otherWritten.length ? ""
    : heading("Not added", otherShown.length) + (otherWritten.length ? list(otherWritten, true) : otherNone);
  // THE SYNC FOR ALL TABLES (issue 1218): its line over Added, its dialog and what saving it did beside it
  const allLine = renderSyncAllLine(s, readOnly, syncAll?.open === true && readOnly === null);
  if (syncAll?.open && readOnly === null && allLine) {
    pops.push(pop(SYNC_ALL_ID, renderSyncAll(syncAll.choice ?? null, syncAll.plan ?? null, { picked: syncAll.picked ?? null, switchOwn: syncAll.switchOwn === true,
      big: syncAll.big ?? [], step: syncAll.step ?? "choose", saving: sending("syncall:") }), { kind: "dialog", label: "Sync for all tables" }));
  } else if (syncAll?.outcome && allLine) {
    pops.push(pop(SYNC_ALL_ID, "failure" in syncAll.outcome ? `${renderFailure(syncAll.outcome.failure)}<p class="pop-actions">${button("Dismiss", { dismissSyncAll: "", popClose: "" }, "small")}</p>`
      : renderSyncAllSaved(syncAll.outcome.saved)));
  }
  // NAMING THE PUBLICATION (issue 1247): its dialog, or what saving it did, where it was opened from
  if (pubName !== null && pubName.from !== null && readOnly === null && (pubName.open || pubName.outcome)) {
    const at = pubAnchor(pubName.from);
    pops.push(pop(at.anchor, pubName.open ? renderNamePublication(pubName.offer, pubName.review, { step: pubName.step, picked: pubName.picked, typed: pubName.typed, saving: sending("pubname:") })
      : "failure" in pubName.outcome ? `${renderFailure(pubName.outcome.failure)}<p class="pop-actions">${button("Dismiss", { dismissPublication: "", popClose: "" }, "small")}</p>`
      : renderPublicationSaved(pubName.outcome.saved), { kind: pubName.open ? "dialog" : "status", label: pubName.open ? "Name a publication" : "", orAnchor: at.orAnchor }));
  }
  return stray + (viewOnly !== null ? readOnlyLine("Tables are not added, removed or synced", viewOnly)
    : readOnly === null ? "" : `<p class="count">You can't add or remove tables from this page. ${esc(readOnly)}${deployLink(s.sourcesReadOnlyKind, s.pageDeployDocs)}</p>`) +
    allLine + matching + addedHtml + otherHtml + pops.join("") + moreRows("tables", Math.min(limit, shown), shown, TABLE_ROWS) + sizesFailed +
    (added ? `<p class="dim">A synced table's size is measured every 10 minutes, once its rows are written to disk.</p>` : "");
}

/**
 * WHAT A TABLE THAT LIKELY WON'T FIT ON DISK OFFERS (`outcome.anyway`, the run's `disk_short`, src/duck/disk-fit.ts):
 * the run's words above it, then going ahead anyway with what was sent (Add anyway, or Save anyway after a column
 * form), choosing fewer columns (Columns…, where no form is open), and Dismiss. Nothing was written until one is pressed.
 */
function anywayActions(t, outcome, busy, withDismiss) {
  if (!outcome.anyway) return "";
  const saving = outcome.at === "columns";
  const go = saving ? sendButton("Save anyway", "Saving…", { goAnyway: t.table }, "primary small", { busy: busy("columns", t.table) })
    : sendButton("Add anyway", "Adding…", { goAnyway: t.table }, "primary small", { busy: busy("add", t.table) });
  const fewer = withDismiss && !saving && !t.added ? ` ${button("Columns…", { choose: t.table }, "small")}` : "";
  return `<p class="pop-actions">${go}${fewer}${withDismiss ? ` ${button("Dismiss", { dismissOutcome: "", popClose: "" }, "small")}` : ""}</p>`;
}

/** The line after the read-only reason, where a deploy is the way out (`/api/state` `sourcesReadOnlyKind`: `deployed`,
 *  `unwritable`), linking to how to change a deployed project (`/api/state` `pageDeployDocs`: the README's section, or
 *  the host's own steps, MASON_UI_DEPLOY_DOCS_URL, src/cli/ui-deploy-docs.ts). None where whether the files are
 *  read-only cannot be told (`unknown`: a setting or a config to repair, which a deploy does not help with), or where
 *  the state names no URL. As `ROLES_DOCS_URL` (users.js): no referrer, since the page's address may carry a host's
 *  token, and the same tab, since a host may serve the page in a sandbox with no `allow-popups`. */
const deployLink = (kind, url) => (kind === "deployed" || kind === "unwritable") && typeof url === "string" && url !== ""
  ? ` <a href="${esc(url)}" rel="noreferrer">Read how to change a deployed project</a>.` : "";

/** The Size cell of a table not added: its estimated synced size (`/api/state` `estimateBytes`), said as an estimate. */
export const estimateCell = (bytes) => ({ text: `~${bytesText(bytes)}`,
  title: `About ${bytesText(bytes)} on disk once synced, every column: estimated from your database's catalog` });

/** What a refusal keeps to go ahead anyway: what was sent, when the run said the table likely won't fit on disk. */
const anyway = (failure, columns, key, sent) => failure?.code === "disk_short" ? { anyway: { columns, key, sent } } : {};

export const page = {
  id: "tables",
  title: "Tables",
  create(ctx) {
    const m = { removing: null, choosing: null, columns: null, outcome: null, ticked: null, held: null, heldFilter: null, heldFailed: null, filter: "", failed: false, synced: null, limit: TABLE_ROWS,
      // the syncs by hand this page follows to their end (`/api/state` `tables[].syncByHand`, by id): the ones it started,
      // and the ones it saw running (a reload mid-sync, another tab, mason sync) — what each did is said when it ends
      watching: new Set(),
      // the two lists as last laid out (`layoutOf`): null until the state is first read
      order: null,
      // the table whose Sync choice is open, what `GET api/tables/<table>/sync` answered for it (null while read), the
      // choice whose question is asked before it is saved, and the read in flight: ONE at a time for the page, never on
      // a timer — each is a connection to the database
      syncOpen: null, syncChoice: null, syncAsk: null, syncRead: null, syncPicked: null, heldNow: null,
      // THE SYNC FOR ALL TABLES' DIALOG (issue 1218): open or not, its choices (`GET api/sync-all`), the sync ticked,
      // whether the tables with their own switch too, the big tables ticked, the step, what saving it would do (the
      // plan, read again at each change of the ticks), and what saving did — beside its line until dismissed
      syncAll: { open: false, choice: null, picked: null, switchOwn: false, big: [], step: "choose", plan: null, outcome: null },
      // NAMING THE PUBLICATION LIVE READS (issue 1247): open or not, where it was opened from (a table, or "" for all
      // tables), the publications read (`GET api/publication`), the one ticked and the name typed, the step, the name
      // checked, and what saving did — beside the control it was opened from until dismissed
      pubName: { open: false, from: null, offer: null, picked: null, typed: "", step: "choose", review: null, outcome: null },
      // whether the table whose form is open was added when it opened (its column form, issue 884: else Columns…, its
      // add); what is being sent is the shell's (`ctx.sending`)
      choosingAdded: false };
    const state = () => ctx.read("api/state")?.body ?? null;
    const monotone = createMonotone();
    // the details open (a copy's whole error), by key: a poll rewrites the part, and they stay open
    const opened = createOpenSet();
    // THE LISTS ARE LAID OUT (from the latest state: Added and Not added) at ONE set of moments: the page shown
    // (`route`, which `show` calls every time, drops it, and the next state read lays it out; a reload is a new page),
    // the search box's text or Failed only changed. Never at a poll or an action's answer, so a table whose added mark
    // changes — from this page or `mason add` / `mason remove` beside it — keeps its row until the next of them.
    const layOut = () => { const s = state(); m.order = Array.isArray(s?.tables) ? layoutOf(s.tables) : null; };
    // WHILE A FORM IS OPEN OR A REMOVE ASKS, THE TABLES ARE RENDERED FROM THE STATE THEY WERE OPENED OVER (`held`): the
    // run reads the catalog again every few seconds, and a live database's row estimates move, so a part written from
    // each poll's state would be rewritten under the person — the form's ticks gone, the confirm's button replaced under
    // the click. So the list is FROZEN for as long as a form stays open or a Remove asks — however long that is, with no
    // refresh in between (its rows and its added marks may be minutes old) — and is written from the latest state again
    // once they Add, Cancel or confirm.
    const hold = () => {
      const held = m.choosing !== null || m.removing !== null || m.syncOpen !== null || m.syncAll.open || m.pubName.open;
      m.heldFilter = held ? m.held === null ? m.filter : m.heldFilter : null;
      m.heldFailed = held ? m.held === null ? m.failed : m.heldFailed : null;
      m.held = held ? m.held ?? state() : null;
      // and the moment it is written as of: an age that moved would rewrite the part under the person (a choice ticked lost)
      m.heldNow = held ? m.heldNow ?? ctx.now().getTime() : null;
      if (m.choosing === null) m.ticked = null;
    };
    // EACH SYNC BY HAND FOLLOWED TO ITS END, from the state just read (`tables[].syncByHand`): one running that the page
    // does not follow yet is followed (a reload mid-sync); one followed that ended is said beside its first table, as
    // its answer — unless a question or a form is open, when it waits for that to close (two popovers never stand on one
    // another); one the state no longer has (the run started again, the table removed) is let go
    const settleSyncs = (s) => {
      const syncs = new Map();
      for (const t of Array.isArray(s.tables) ? s.tables : []) if (t.syncByHand) syncs.set(t.syncByHand.id, t.syncByHand);
      for (const id of [...m.watching]) if (!syncs.has(id)) m.watching.delete(id);
      for (const y of syncs.values()) {
        if (y.state === "syncing") { m.watching.add(y.id); continue; }
        if (!m.watching.has(y.id) || m.choosing !== null || m.removing !== null || m.syncOpen !== null || m.syncAll.open || m.pubName.open) continue;
        m.watching.delete(y.id);
        const table = y.tables.find((x) => s.tables.some((t) => t.table === x)) ?? y.tables[0];
        m.outcome = null;
        // a failure as mason sync says it: what was not synced, and the sync's own reason
        m.synced = y.answer ? { table, synced: y.answer, picked: y.tables }
          : { table, failure: { code: y.failure?.code ?? "failed", message: `${y.tables.join(", ")} ${y.tables.length === 1 ? "was" : "were"} not synced`, why: y.failure?.message ?? "", next: [] } };
      }
    };
    const actions = {
      /** Add a table (`mason add`): the answer beside its actions, then the state read again — the Overview shows its copy starting. */
      async addTable(table, columns = [], key = [], sent = { which: columns.length ? "only" : "all", columns, key }, yes = false) {
        // from the click: the row says Adding… (the page paints before the answer), then the state read again shows the copy
        if (ctx.sending(`add:${table}`)) return false;
        if (m.choosing !== table) { m.outcome = null; m.synced = null; }
        // its form, written again while it is sent, keeps the boxes the person ticked
        else m.ticked = sent;
        const r = await ctx.send(`add:${table}`, "api/pick", json("POST", pickBody(table, columns, key, yes)), { refresh: ["api/state"], onAnswer: (r) => {
          // refused: said over the form, in its popover, written again with the boxes the person had ticked; one that
          // likely won't fit on disk keeps what was sent, for Add anyway
          if ("failure" in r) { m.outcome = { table, failure: r.failure, ...anyway(r.failure, columns, key, sent) }; if (m.choosing === table) m.ticked = sent; return; }
          m.outcome = { table, added: r.body }; m.choosing = null; m.columns = null; hold();
        } });
        return "body" in r;
      },
      /** Open a table's form: its columns read now, once (the state the page polls carries none). */
      async choose(table) {
        // a question opened takes the last answer away: two popovers never stand on one another
        m.choosing = table; m.removing = null; m.syncOpen = null; m.ticked = null; m.columns = null; m.outcome = null; m.synced = null; hold();
        m.choosingAdded = (m.held?.tables ?? []).some((t) => t.table === table && t.added);
        const r = await ctx.ask(columnsPath(table));
        // closed, or another table's opened, while it was read: that answer is not this form's
        if (m.choosing !== table) return false;
        m.columns = "failure" in r ? { table, failure: r.failure } : { table, columns: r.body.columns };
        return true;
      },
      // a refusal said over the form goes with it: it is about what the form sent
      cancelChoose() { if (m.outcome !== null && m.outcome.table === m.choosing && "failure" in m.outcome) m.outcome = null; m.choosing = null; m.columns = null; hold(); },
      /** Save an added table's column form (`mason add <table> --columns …`, its sync kept): the answer beside its
       *  columns' summary, then the state read again; refused, said over the form, its boxes as they were ticked. */
      async saveColumns(table, columns = [], key = [], sent = { which: columns.length ? "only" : "all", columns, key }, yes = false) {
        const t = (m.held ?? state())?.tables.find((x) => x.table === table);
        if (!t?.added || ctx.sending(`columns:${table}`)) return false;
        // the form, written again while it is sent (Save says Saving…), keeps the boxes the person ticked
        if (m.choosing === table) m.ticked = sent;
        const r = await ctx.send(`columns:${table}`, "api/pick", json("POST", columnsBody(t, columns, key, yes)), { refresh: ["api/state"], onAnswer: (r) => {
          if ("failure" in r) { m.outcome = { table, failure: r.failure, at: "columns", ...anyway(r.failure, columns, key, sent) }; if (m.choosing === table) m.ticked = sent; return; }
          m.outcome = { table, added: r.body, at: "columns" }; m.choosing = null; m.columns = null; hold();
        } });
        return "body" in r;
      },
      /** Open a table's Sync choice: its sync, its polls' cost and Live's checks read now, once — after any read still in
       *  flight, so the page never has two checks of the database open at once. */
      async chooseSync(table) {
        m.syncOpen = table; m.syncChoice = null; m.syncAsk = null; m.syncPicked = null; m.choosing = null; m.removing = null; m.outcome = null; m.synced = null; hold();
        const before = m.syncRead;
        const read = (async () => { await before; return ctx.ask(syncPath(table)); })();
        m.syncRead = read;
        const r = await read;
        if (m.syncRead === read) m.syncRead = null;
        // closed, or another table's opened, while it was read: that answer is not this choice's
        if (m.syncOpen !== table) return false;
        m.syncChoice = "failure" in r ? { table, failure: r.failure } : r.body;
        return true;
      },
      cancelSync() { m.syncOpen = null; m.syncChoice = null; m.syncAsk = null; m.syncPicked = null; hold(); },
      backSync() { m.syncAsk = null; },
      /** A choice submitted: asked first when it must be (a big table's poll, Live with a warning), else saved. */
      chooseSyncValue(table, value) {
        if (m.syncOpen !== table || m.syncChoice?.table !== table || "failure" in m.syncChoice || typeof value !== "string") return false;
        if (syncQuestion(m.syncChoice, value) !== null) { m.syncAsk = value; return true; }
        return actions.saveSync(table, value);
      },
      /** Save a table's sync (`mason add <table> --sync …`, its columns kept): the answer, or the refusal as the run words
       *  it — Live's checks read again there — beside its sync, then the state read again. */
      async saveSync(table, value) {
        // the choice stays open while it is sent, its Save saying Saving…; then the answer beside its sync
        const r = await ctx.send(`syncsave:${table}`, "api/pick", json("POST", syncBody(table, value)), { refresh: ["api/state"], onAnswer: (r) => {
          m.syncOpen = null; m.syncChoice = null; m.syncAsk = null; m.syncPicked = null; hold();
          m.outcome = "failure" in r ? { table, failure: r.failure, at: "sync" } : { table, added: r.body, at: "sync" };
        } });
        return "body" in r;
      },
      /** Open the sync for all tables' choice: the sync now, the tables with their own and the polls, read now. */
      async chooseSyncAll() {
        m.syncAll = { open: true, choice: null, picked: null, switchOwn: false, big: [], step: "choose", plan: null, outcome: null };
        m.choosing = null; m.removing = null; m.syncOpen = null; m.outcome = null; m.synced = null; hold();
        const r = await ctx.ask(syncAllPath());
        if (!m.syncAll.open) return false;
        m.syncAll.choice = "failure" in r ? { failure: r.failure } : r.body;
        return true;
      },
      /** What saving it would do, read for the choice as it stands (the sync, the tables with their own, the big ticked):
       *  the review step. A read begun before the ticks changed is not this review's. */
      async reviewSyncAll() {
        const a = m.syncAll;
        if (!a.open || a.choice === null || "failure" in a.choice) return false;
        const asked = { sync: a.picked ?? a.choice.now.value, switchOwn: a.switchOwn, big: [...a.big] };
        a.step = "review"; a.plan = null; a.asked = asked;
        const r = await ctx.ask(syncAllPath(asked));
        if (!m.syncAll.open || m.syncAll.asked !== asked) return false;
        m.syncAll.plan = "failure" in r ? { failure: r.failure } : r.body;
        return true;
      },
      backSyncAll() { m.syncAll.step = "choose"; m.syncAll.plan = null; m.syncAll.big = []; },
      cancelSyncAll() { m.syncAll = { ...m.syncAll, open: false, choice: null, plan: null, step: "choose" }; hold(); },
      /** Save it (`POST api/sync-all`, the one writer of the sources file): the answer beside its line, then the state. */
      async saveSyncAll() {
        const a = m.syncAll;
        if (!a.open || a.step !== "review" || a.plan === null || "failure" in a.plan || !a.asked) return false;
        const r = await ctx.send("syncall:", "api/sync-all", json("POST", syncAllBody(a.asked)), { refresh: ["api/state"], onAnswer: (r) => {
          m.syncAll = { open: false, choice: null, picked: null, switchOwn: false, big: [], step: "choose", plan: null, outcome: "failure" in r ? { failure: r.failure } : { saved: r.body } };
          hold();
        } });
        return "body" in r;
      },
      dismissSyncAll() { m.syncAll.outcome = null; },
      /** Name a publication (issue 1247), opened from a table's Sync choice (`from`: the table) or the sync for all
       *  tables' ("") in its place: the database's publications read now, once. */
      async namePublication(from) {
        m.pubName = { open: true, from, offer: null, picked: null, typed: "", step: "choose", review: null, outcome: null };
        m.syncOpen = null; m.syncChoice = null; m.syncAsk = null; m.syncPicked = null;
        m.syncAll = { ...m.syncAll, open: false, choice: null, plan: null, step: "choose" };
        m.choosing = null; m.removing = null; m.outcome = null; m.synced = null; hold();
        const r = await ctx.ask(publicationPath());
        if (!m.pubName.open || m.pubName.from !== from) return false;
        m.pubName.offer = "failure" in r ? { failure: r.failure } : r.body;
        return true;
      },
      /** The name chosen or typed, checked against the added tables before it is saved: the review step. A check begun
       *  before another name was asked is not this review's. */
      async reviewPublication(name) {
        const p = m.pubName;
        if (!p.open || p.offer === null || "failure" in p.offer || typeof name !== "string") return false;
        p.step = "review"; p.review = null; p.asked = name;
        const r = await ctx.ask(publicationPath(name));
        if (!m.pubName.open || m.pubName.asked !== name || m.pubName.step !== "review") return false;
        m.pubName.review = "failure" in r ? { failure: r.failure } : r.body;
        return true;
      },
      backPublication() { m.pubName.step = "choose"; m.pubName.review = null; },
      cancelPublication() { m.pubName = { ...m.pubName, open: false, offer: null, review: null, step: "choose" }; hold(); },
      /** Save it (`POST api/publication`, the one writer of the sources file): the answer beside the control it was
       *  opened from — the name saved and the publication checked again —, then the state. */
      async savePublication() {
        const p = m.pubName;
        if (!p.open || p.step !== "review" || p.review === null || "failure" in p.review || typeof p.asked !== "string") return false;
        const r = await ctx.send("pubname:", "api/publication", json("POST", { name: p.asked }), { refresh: ["api/state"], onAnswer: (r) => {
          m.pubName = { open: false, from: p.from, offer: null, picked: null, typed: "", step: "choose", review: null, outcome: "failure" in r ? { failure: r.failure } : { saved: r.body } };
          hold();
        } });
        return "body" in r;
      },
      dismissPublication() { m.pubName.outcome = null; },
      askRemoveTable(table) { m.removing = table; m.choosing = null; m.syncOpen = null; m.outcome = null; m.synced = null; hold(); },
      cancelRemoveTable() { m.removing = null; hold(); },
      /** Remove a table (`mason remove`), once asked: the answer beside its actions, then the state read again. */
      async confirmRemoveTable(table) {
        // the question stays while it is sent, its button saying Removing…: a second press sends nothing
        const r = await ctx.send(`remove:${table}`, "api/remove", json("POST", { tables: [table] }), { refresh: ["api/state"], onAnswer: (r) => {
          m.removing = null; hold();
          m.outcome = "failure" in r ? { table, failure: r.failure } : { table, removed: r.body };
        } });
        return "body" in r;
      },
      /** Add anyway (or Save anyway): what was sent, sent again with yes, though it likely won't fit on disk. */
      goAnyway(table) {
        const o = m.outcome;
        if (o === null || o.table !== table || !o.anyway) return false;
        const a = o.anyway;
        return o.at === "columns" ? actions.saveColumns(table, a.columns, a.key, a.sent, true) : actions.addTable(table, a.columns, a.key, a.sent, true);
      },
      dismissOutcome() { m.outcome = null; },
      /** Sync a table now (`mason sync <table>`): the run answers as the sync starts (issue 1007: a big table's sync
       *  outlasts a proxy's wait), so the page follows it in the state — Syncing… while it runs, then what it did, or
       *  why it failed, beside its Sync (`settleSyncs`). A refusal is the answer at once. */
      async syncTable(table) {
        if (ctx.sending(`sync:${table}`)) return false;
        m.outcome = null; m.synced = null;
        const r = await ctx.send(`sync:${table}`, "api/sync", json("POST", { tables: [table] }), { refresh: ["api/state"], onAnswer: (r) => {
          // followed by its id until the state says it ended
          if ("body" in r && typeof r.body?.sync?.id === "number") m.watching.add(r.body.sync.id);
          // already syncing (another tab, mason sync, its schedule): in progress, in the run's words, and how to follow it
          // on the page; any other refusal is the failure it is
          else if ("failure" in r) m.synced = r.failure.code === "busy" ? { table, busy: busyHere(r.failure) } : { table, failure: r.failure };
        } });
        // already syncing: its row shows when it ends, so the state is read now
        if ("failure" in r && r.failure.code === "busy") await ctx.refresh(["api/state"]);
        return "body" in r;
      },
      dismissSynced() { m.synced = null; },
      /** Escape with no question open: the answer or refusal beside a row goes, as its Dismiss does */
      dismissAnswer() { m.outcome = null; m.synced = null; m.syncAll.outcome = null; m.pubName.outcome = null; },
      /** The search box's text: kept here, so every poll writes the lists filtered by it. */
      filterTables(text) { m.filter = text; m.limit = TABLE_ROWS; layOut(); },
      /** Failed only, beside it: the failed tables alone (true), or every table (anything else). */
      failedOnly(on) { m.failed = on === true; m.limit = TABLE_ROWS; layOut(); },
      /** Write TABLE_ROWS more of the tables that pass, or all of them. */
      showMoreTables() { m.limit += TABLE_ROWS; },
      showAllTables() { m.limit = Infinity; },
    };
    return {
      model: m,
      reads: () => [{ path: "api/state", everyMs: POLL_MS }, { path: SIZES_PATH, everyMs: 60_000 }],
      afterRead() {
        const s = state();
        if (s === null) return;
        if (m.order === null) layOut();
        // a table removed or added elsewhere (mason remove, mason add) takes its confirm or its form with it
        const added = (table) => s.tables.some((t) => t.table === table && t.added);
        if (m.removing !== null && !added(m.removing)) m.removing = null;
        // a form's table added (Columns…) or removed (its column form) elsewhere takes the form with it
        if (m.choosing !== null && added(m.choosing) !== m.choosingAdded) m.choosing = null;
        if (m.syncOpen !== null && !added(m.syncOpen)) { m.syncOpen = null; m.syncChoice = null; m.syncAsk = null; }
        settleSyncs(s);
        hold();
      },
      actions,
      view() {
        const s = m.held ?? state();
        const sizes = ctx.read(SIZES_PATH);
        // held still while a form is open or a Remove asks, the search box's text and Failed only included: nothing moves under the person
        const latest = state();
        return {
          "tables-cards": latest ? renderTablesCards(latest) : "",
          tables: s ? renderTables(s, { removing: m.removing, choosing: m.choosing, columns: m.columns, outcome: m.outcome, ticked: m.ticked, now: m.heldNow ?? ctx.now().getTime(),
            filter: m.held ? m.heldFilter : m.filter, failed: m.held ? m.heldFailed : m.failed, sending: ctx.sending, shares: monotone.of(latest ?? s), before: monotone.before, synced: m.synced, open: opened.has, limit: m.limit, order: m.order,
            syncOpen: m.syncOpen, syncChoice: m.syncChoice, syncAsk: m.syncAsk, syncPicked: m.syncPicked, syncAll: m.syncAll, pubName: m.pubName,
            sizes: sizes === undefined ? undefined : sizes.failure ? { failure: sizes.failure } : sizes.body }) : "",
        };
      },
      submit(form, FormData) {
        // a table's form is written into the tables part: the ticked boxes sent as they are (FormData's getAll: the
        // values of the boxes ticked, in the page's order)
        // a table's Sync choice: the one choice ticked
        if (form.dataset?.syncForm !== undefined) return actions.chooseSyncValue(form.dataset.syncForm, new FormData(form).get("sync"));
        // the sync for all tables: its choice reviewed, then saved
        if (form.dataset?.syncAllForm !== undefined) {
          const f = new FormData(form);
          m.syncAll.picked = f.get("sync") ?? m.syncAll.picked; m.syncAll.switchOwn = f.get("switchOwn") === "1";
          return actions.reviewSyncAll();
        }
        if (form.dataset?.syncAllReview !== undefined) return actions.saveSyncAll();
        // naming the publication: the one ticked, or the name typed (sent as it is: the server holds it to its rules)
        if (form.dataset?.pubForm !== undefined) {
          const f = new FormData(form);
          const picked = f.get("pub") ?? m.pubName.picked ?? "";
          m.pubName.typed = String(f.get("typed") ?? m.pubName.typed);
          m.pubName.picked = picked;
          return actions.reviewPublication(picked === "" ? m.pubName.typed.trim() : picked);
        }
        if (form.dataset?.pubReview !== undefined) return actions.savePublication();
        if (form.dataset?.pickForm === undefined) return null;
        const table = form.dataset.pickForm, saving = m.choosingAdded && table === m.choosing;
        const f = new FormData(form);
        const s = columnsSent(f);
        // Only these with no box ticked: refused here, over the form as it was
        if (s === null) {
          m.outcome = { table, failure: NO_COLUMNS, ...(saving ? { at: "columns" } : {}) };
          m.ticked = { which: "only", columns: [], key: f.getAll("key") };
          return true;
        }
        // an added table's column form: its columns saved; else Columns…: the table added with them
        if (saving) return actions.saveColumns(table, s.columns, s.key, s.sent);
        return actions.addTable(table, s.columns, s.key, s.sent);
      },
      /** `#tables?show=failed` (where the Overview's failed card leads): Failed only, its box ticked; any other `show`
       *  (an older bookmark's `added` or `not-added`): every table, its box clear. */
      route(params, { doc } = {}) {
        // shown (again): the lists laid out anew, from the state read for it (until then, from the last: the same rule)
        m.order = null;
        if (params.show === undefined) return;
        actions.failedOnly(params.show === "failed");
        const box = doc?.getElementById?.("tables-failed");
        if (box) box.checked = m.failed;
      },
      click(d) {
        if (d.showMore === "tables") return actions.showMoreTables() ?? true;
        if (d.showAll === "tables") return actions.showAllTables() ?? true;
        if (d.addTable !== undefined) return actions.addTable(d.addTable);
        if (d.goAnyway !== undefined) return actions.goAnyway(d.goAnyway);
        if (d.choose !== undefined) return actions.choose(d.choose);
        if (d.cancelChoose !== undefined) return actions.cancelChoose() ?? true;
        if (d.removeTable !== undefined) return actions.askRemoveTable(d.removeTable) ?? true;
        if (d.cancelRemoveTable !== undefined) return actions.cancelRemoveTable() ?? true;
        if (d.confirmRemoveTable !== undefined) return actions.confirmRemoveTable(d.confirmRemoveTable);
        if (d.dismissOutcome !== undefined) return actions.dismissOutcome() ?? true;
        if (d.syncTable !== undefined) return actions.syncTable(d.syncTable);
        if (d.dismissSynced !== undefined) return actions.dismissSynced() ?? true;
        if (d.chooseSync !== undefined) return actions.chooseSync(d.chooseSync);
        if (d.cancelSync !== undefined) return actions.cancelSync() ?? true;
        if (d.backSync !== undefined) return actions.backSync() ?? true;
        if (d.saveSync !== undefined) return actions.saveSync(d.saveSync, d.sync);
        if (d.chooseSyncAll !== undefined) return actions.chooseSyncAll();
        if (d.cancelSyncAll !== undefined) return actions.cancelSyncAll() ?? true;
        if (d.backSyncAll !== undefined) return actions.backSyncAll() ?? true;
        if (d.dismissSyncAll !== undefined) return actions.dismissSyncAll() ?? true;
        if (d.namePublication !== undefined) return actions.namePublication(d.namePublication);
        if (d.cancelPublication !== undefined) return actions.cancelPublication() ?? true;
        if (d.backPublication !== undefined) return actions.backPublication() ?? true;
        if (d.dismissPublication !== undefined) return actions.dismissPublication() ?? true;
        return null;
      },
      toggle: (target) => opened.toggle(target),
      /** Escape with no question or form open: the answer beside a row goes (null: none is shown) */
      dismiss() { if (m.outcome === null && m.synced === null && m.syncAll.outcome === null && m.pubName.outcome === null) return null; actions.dismissAnswer(); return true; },
      input(target) {
        // a choice ticked in an open Sync choice: kept, so a rewrite of the part writes it as ticked (nothing to paint now)
        if (target.name === "sync" && target.form?.dataset?.syncForm === m.syncOpen) { m.syncPicked = target.value; return null; }
        // the sync for all tables' choice: kept as ticked; a big table ticked or not, what saving does read again
        if (target.form?.dataset?.syncAllForm !== undefined) {
          if (target.name === "sync") m.syncAll.picked = target.value;
          if (target.name === "switchOwn") m.syncAll.switchOwn = target.checked === true;
          return null;
        }
        // the publication ticked, or the name typed (which ticks Another name): kept, so a rewrite writes them as they are
        if (target.form?.dataset?.pubForm !== undefined) {
          if (target.name === "pub") m.pubName.picked = target.value;
          if (target.name === "typed") { m.pubName.typed = target.value; m.pubName.picked = ""; }
          return null;
        }
        if (target.name === "big" && target.form?.dataset?.syncAllReview !== undefined) {
          const big = m.syncAll.big.filter((t) => t !== target.value);
          m.syncAll.big = target.checked === true ? [...big, target.value] : big;
          return actions.reviewSyncAll();
        }
        if (target.id === "tables-failed") return actions.failedOnly(target.checked === true) ?? true;
        if (target.id !== "tables-filter") return null;
        return actions.filterTables(target.value) ?? true;
      },
    };
  },
};
