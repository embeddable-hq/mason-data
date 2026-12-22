/**
 * THE RUN'S COMMAND SERVER (`mason start`; a server for the `mason` command alone, the CLI's UI part dropped
 * completely). `mason status`, `mason wait`, `mason sync`, `mason logs --requests`, and `mason add` and `mason remove`
 * while it is up, ask it (src/cli/control.ts): it reads the database's catalog, writes the tables added and removed into
 * the project's sources file (src/cli/source-edit.ts, the check-and-write the commands call themselves while Mason is
 * down) — the sync, told of the change, starts copying a table at once — and says where everything is.
 *
 * Every request passes the run's guard (src/cli/security.ts): loopback, the Host header, and the run's token, which
 * the commands send as `Authorization: Bearer` from the run's settings file.
 *
 * What it knows it reads where the run keeps it: the copies from the sync (src/duck/sync.ts), the statements from the
 * request log (src/duck/requests.ts). Added is a fact about the project's files: a table is added when its sources file
 * names it.
 *
 * THE WEB PAGE (src/web/, `mason ui`, docs/WEB-UI.md): under `mason start` it also serves one page and its files (the
 * shell, its pages' modules, the stylesheet), from an allowlist read when it starts (`pageFiles`), and the users the
 * page manages (`/api/users`, the functions `mason user` calls). The page reads the same JSON the commands read; a refusal carries `failure`, the CLI's Failure
 * shape (message, why, fix, next), so the page says it as the command would. Under `mason serve` it serves the same page,
 * on loopback alone, to a browser on another machine through `mason ui --ssh` (src/cli/ui-ssh.ts, `openTunnel` below).
 *
 * LOOPBACK BY CONSTRUCTION: `listenOnLoopback` is how this server listens, and it takes no address. No setting names
 * one, and a container's page is reached from inside the container, never published (docs/WEB-UI.md).
 */
import { presetsForPage } from "./address-presets.ts";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { readBody, sendJson } from "../lib/http-json.ts";
import { projectFingerprint } from "../lib/project-files.ts";
import { guard, newTunnel, SECURITY_HEADERS, type PageTunnel } from "./security.ts";
import type { BackLink } from "./ui-back-link.ts";
import type { PageAccount } from "./ui-account.ts";
import { DEPLOY_DOCS_DEFAULT } from "./ui-deploy-docs.ts";
import type { PageNav } from "./ui-nav.ts";
import { PAGE_READ_ONLY_WHY, pageAllows, pageReadOnlyRefusal, pageWrite, type PageArea } from "./ui-read-only.ts";
import { maskedUrl, type Source, type SourceFacts, type SourceTable } from "./preflight.ts";
import { CATALOG_READ_HEADER, type ActRead } from "./source-catalog.ts";
import { liveColumns, liveForAll, liveOf, POLL_PRESETS, syncChoice, type LiveAsk, type LiveCheck, type LiveVerdict, type SyncChoice } from "./sync-choice.ts";
import { liveReadinessFailure, namedPublication } from "./replication-mode.ts";
import { checkPublication, namingRefusal, ownPublication, publicationNameProblem, publishedTables, readOffer, switchPrice, type PublicationOffer } from "./publication-name.ts";
import type { PgConnection } from "../cdc/pg-wire.ts";
import { unreplicable } from "./source-check.ts";
import { errorJson, nextJson, type Failure, type NextStep } from "./command.ts";
import { phaseCounts, readiness, syncProgressOf, syncTotals, tableSync, type SyncFacts, type SyncTotals } from "./readiness.ts";
import { restartsFact, type Restart } from "./supervise.ts";
import { withRestarts, type SyncEvents } from "../duck/events.ts";
import { fileStamp, syncedDataBytes, walBytes } from "../duck/file-bytes.ts";
import { NO_ROLES, type RolesLive } from "../duck/grants.ts";
import { addedNext, addUser, attributesToAdd, disabledNext, disableUser, enabledNext, enableUser, fromNext, listUsers, rangesText, removeUser, REMOVED_NEXT, roleToAdd, setUserFrom, withLastUsed } from "./user.ts";
import { userRole } from "./roles.ts";
import type { RunState, SourcesReadOnlyKind } from "./commands.ts";
import { clientLink, postgresFacts } from "./pg-url.ts";
import type { GeneratedStatus } from "../duck/generated.ts";
import { catalogTable, copiedColumns, effectiveSync, entryName, everyColumnLeavesOut, parseSourceText, shownPath, type CatalogColumn, type ProjectSource, type SourceFile } from "./sources.ts";
import { projectWriteRefusal, projectWriteState } from "./project.ts";
import { addEntry, planSyncForAll, plannedEntry, Refusal, removeEntries, setPublication, setSyncForAll, sourceToEdit, type EditCatalog, type EditTarget, type PickResult, type PollMeasure, type RemoveResult } from "./source-edit.ts";
import { shortageOf, shortageWarning, syncedEstimate, type DiskRoom, type DiskShortage } from "../duck/disk-fit.ts";
import { notAddedRefusal, PollRefused, type AddedTable, type CopyState, type DiskStatus, type PolledTable, type StreamedAnswer, type StreamStatus } from "../duck/sync.ts";
import type { StoredFacts } from "../duck/reread.ts";
import { SyncsByHand, type SyncByHand } from "./sync-by-hand.ts";
import { agoText, DEFAULT_SYNC, parseAskedSync, parseSync, syncText, type AskedSync } from "../lib/table-sync.ts";
import type { LogBuffer } from "../lib/log-buffer.ts";
import type { ClientActivity, LedgerRequest, QueryWindow, RequestLedger, UnsupportedSql } from "../duck/requests.ts";
import { eventLimit, requestFilter, requestFilterText, SLOW_MS, timeOf } from "./request-filter.ts";
import type { PgApiServer } from "../api/postgres/server.ts";
import { tunnelReport, type RunShares } from "./share-run.ts";
import { pageWithIcon } from "./ui-icon.ts";
import type { TitleFile } from "./ui-title.ts";
import { UI_ERROR_BODY_MAX, uiErrorReport, type UiErrors } from "./ui-errors.ts";
import type { PageShares } from "./page-share.ts";
import type { KeptPathStatus } from "../duck/kept.ts";
import { unsizedTables, type CopySize, type UnsizedTable, type UsageFacts, type UsageSample, type UsageSampler } from "../duck/usage.ts";
import { FRESH_SAMPLES, type RunMetrics } from "./metrics.ts";
import { isActive, readUsers } from "../duck/users.ts";

/** The page's views (src/web/routes.js, the one list: the page imports it too), as a report of its error names them:
 *  each view's hash, and the host's view. Plain JavaScript beside the code, hence its shape declared here. */
const pageRoutes = await import("../web/routes.js" as string) as { VIEW_HASHES: Readonly<Record<string, string>>; HOST_PAGE: string };
const PAGE_VIEWS: ReadonlySet<string> = new Set([...Object.values(pageRoutes.VIEW_HASHES), pageRoutes.HOST_PAGE]);

/** A statement answered in this many milliseconds or more is slow (one constant: src/api/request-log.ts SLOW_MS, the
 *  request log's `slow` filter's and a slow statement's plan's too): what mason status lists (src/duck/requests.ts slow). */
export { SLOW_MS };

export interface RunContext {
  source: Source;
  /** the database's catalog as last read, whatever its age: what a reader that must never connect reads (a usage sample, `/metrics`) */
  facts: () => SourceFacts;
  /** what SHOWS the catalog asks (`/api/state`; src/cli/source-catalog.ts `fresh`, issue 890): a read under a minute
   *  old, waited for at most `STATE_WAIT_MS`, else the last one — never on a timer. Absent: `facts` as it is (a test's) */
  freshFacts?: () => Promise<void>;
  /** what ACTS on it asks (an add, a remove, a table's columns or Sync choice, `/api/state?fresh=1` for mason add;
   *  src/cli/source-catalog.ts `actRead`): a read begun after it asked — or, `carried`, the read an earlier request of
   *  the same act was given (the `x-mason-catalog-read` header), so one read serves a whole add — or the failure that says
   *  why there is none: a read that failed, or one still running (`running`: the same number may be waited on again).
   *  Never an older read in its place (the re-checks of PR 900). Absent: `facts` as it is (a test's) */
  factsNow?: (carried: number | null) => Promise<ActRead>;
  warnings: string[];
  /** what the read of a libc collation's order leaves to say (src/duck/libc-order.ts libcOrderNote), or null: mason status */
  textOrder?: string | null;
  /** the slot and publication the run streams through NOW (src/cli/replication-mode.ts; `owned`: the publication is
   *  Mason's own, else the operator named it, only read), or null while no table's sync is replication (src/duck/sync.ts
   *  `streams`): it changes as the sources file does */
  replication: () => { slot: string; publication: string; owned: boolean } | null;
  port: number;
  token: string;
  /** the web page (src/web/, `mason ui`): both runs serve it, on loopback alone (`listenOnLoopback`); false in a test
   *  of the commands' server */
  page: boolean;
  /** this is `mason serve`'s run: the page is read through `mason ui --ssh`, and says what that changes */
  served?: boolean;
  /** MASON_UI_READ_ONLY=1 (src/cli/ui-read-only.ts): every change the page asks for is refused, and it offers none */
  pageReadOnly?: boolean;
  /** MASON_UI_READ_ONLY_ALLOW (src/cli/ui-read-only.ts): what a read-only page may still change (`tables`, `users`), validated at
   *  the start; read only under `pageReadOnly` */
  pageReadOnlyAllow?: readonly PageArea[];
  /** MASON_UI_BACK_URL and MASON_UI_BACK_LABEL (src/cli/ui-back-link.ts): the page's link back to the site that links to
   *  it, validated at the start, or null */
  pageBack?: BackLink | null;
  /** MASON_UI_NAV_<ITEM>_URL and MASON_UI_NAV_LINKS (src/cli/ui-nav.ts): the sidebar's items replaced by the host's pages,
   *  and the host's own links, validated at the start, or null. Links only: what the server answers is unchanged */
  pageNav?: PageNav | null;
  /** MASON_UI_ACCOUNT (src/cli/ui-account.ts): who is signed in to the host, at the sidebar's foot, a label and a URL,
   *  validated at the start, or null */
  pageAccount?: PageAccount | null;
  /** MASON_UI_DEPLOY_DOCS_URL (src/cli/ui-deploy-docs.ts): where the page sends a person to change a deployed project,
   *  validated at the start; the README's section when absent */
  pageDeployDocs?: string;
  /** MASON_UI_OVERVIEW_CARD (src/cli/ui-host-view.ts): the path, relative to the page's address, the Overview reads the
   *  host's card from, validated at the start, or null. The page reads it, never the server */
  pageCard?: string | null;
  /** MASON_UI_ICON (src/cli/ui-icon.ts): the page's icon, a data: URL validated at the start, or null. Written into the
   *  page's HTML once, when the server starts (`pageWithIcon`) */
  pageIcon?: string | null;
  /** MASON_UI_TITLE_FILE (src/cli/ui-title.ts): the file the header box's label is read from, read again when the page's
   *  document is loaded (`GET /`) and when a command asks the whole state (`?columns=1`), never on the page's polls; or
   *  null, and `/api/state` says no `pageTitle` */
  pageTitle?: Pick<TitleFile, "read" | "last"> | null;
  /** MASON_UI_SOCKET (src/cli/ui-socket.ts): the Unix socket the page is served on too, or null */
  pageSocket?: string | null;
  /** mason serve's MCP endpoint (src/cli/mcp-http.ts): its public address and issuer, or null when it is off */
  mcp?: { url: string; issuer: string } | null;
  /** the project's database is the demo database this run hosts (`mason init demo`, src/cli/demo.ts): mason status says so */
  demo?: boolean;
  /** the project's users (src/cli/user.ts): what `/api/users` lists and changes, with the functions `mason user` calls —
   *  the list (.mason/users.json), the API key their passwords are made with, the database a user connects to, and
   *  where the Postgres API listens (the run's recorded URL), for the URL an added user is shown */
  /** `postgresPublicUrl`: MASON_PG_PUBLIC_URL's address, recorded (src/cli/pg-url.ts `clientLink`), or null */
  users: { file: string; apiKey: string; database: string; postgresUrl: string; postgresPublicUrl?: string | null };
  /** the project's roles as the listener holds them now (src/cli/roles.ts LiveRoles): what `mason user add --role`
   *  is checked against while the run is up, and what `/api/state` says of them; absent: a run with no roles file */
  roles?: () => RolesLive;
  /** what `mason share` opens (src/cli/share-run.ts): mason start's run alone; a server has an address of its own */
  shares?: RunShares;
  /** the web page's Temporary cloud tunnel (src/cli/page-share.ts): the same shares, held by the page's beats; absent with `shares` */
  pageShares?: PageShares;
  /** the web page's own errors (src/cli/ui-errors.ts): `POST /api/ui/error` records them, `/metrics` counts them;
   *  absent, the route answers 404 and `/metrics` says no count */
  uiErrors?: UiErrors;
  /** the project's folder (sources/, mason.yml) */
  folder: () => string | null;
  /** the project's root (where .mason/ is): what messages name files from */
  root: string;
  /** the run's own folder (.mason/): where its supervisor records its restarts */
  home: string;
  /** the run's version (src/cli/version.ts) and when this process started, ms: `engine.version`, `startedAt`, uptime */
  version: string;
  startedAt: number;
  /** the sources file the run copies from as it last read it, and what is wrong with it now (null: nothing); `tables`,
   *  each added table's columns as the run syncs them from its next whole read (absent: a run that does not say) */
  sources: () => { file: SourceFile | null; problem: string | null; tables?: readonly AddedTable[] };
  /** the sources file was edited (`edited`: the tables the edit wrote, `schema.table`): the run reads it again.
   *  `confirmed`: the tables an add wrote against the database's columns, each with the shape of the table it read
   *  (src/cli/preflight.ts `shape`), so a table changed since is no confirmation (src/duck/sync.ts `placeColumns`) */
  sourcesChanged: (edited: readonly string[], confirmed?: ReadonlyArray<{ table: string; shape: string | undefined }>) => void;
  /** a sources file that replicates a table, held to the database's checks for logical replication when this run never
   *  made them (it replicated nothing when it started): the refusal, or null when it may (absent: never refused) */
  checkReplication?: (file: SourceFile) => Promise<Failure | null>;
  /** the database's checks for logical replication of these tables (src/cli/sync-choice.ts `sourceLiveVerdict`:
   *  read-only, in one pass over one connection it closes), or why they could not be read, as a refused check of the
   *  database — what the web page's Sync choice and its Sync for all tables show, and `/api/pick` and `/api/sync-all`
   *  read again at save. Absent: none can be read, so Live is refused (fail closed) */
  liveChecks?: (asked: readonly LiveAsk[]) => Promise<LiveVerdict>;
  /** THE DATABASE'S PUBLICATIONS, read to name one (issue 1247, src/cli/publication-name.ts): `read` runs `work` over one
   *  read-only connection, bounded as the Live checks are, closed after, one read at a time with them; `project`, the
   *  project's name, which Mason's own publication is named from. Absent: none can be read (the demo's: no change log) */
  publications?: { project: string; read: <T>(work: (pg: PgConnection) => Promise<T>) => Promise<T> };
  /** the sources file read as the run reads it, its URL resolved (src/cli/sources.ts readSource) */
  readSource: () => ProjectSource | Failure;
  /** the database's URL the run copies from, as the sources file resolved it at the start */
  runUrl: string;
  log: (m: string) => void;
  /** the run's last log entries (src/lib/log-buffer.ts), fed by the one writer of its log: `/api/logs` */
  logs: Pick<LogBuffer, "recent" | "capacity">;
  /** the Postgres listener: the statements running now, and a cancel of one (`/api/running`, `POST /api/cancel`) */
  listener: Pick<PgApiServer, "running" | "cancel" | "openSessions">;
  /** the run's copy: each added table's copy as the sync has it (how each is kept current: its `kept`), the file it is in */
  duck: { copies: () => CopyState[]; file: string;
    /** a poll of exactly these tables, now (mason sync; src/duck/sync.ts pollNow); in replication mode none, and where the
     *  stream is (`streamed`) */
    poll: (sources: string[]) => Promise<{ at: string; tables: PolledTable[]; streamed?: StreamedAnswer[] }>;
    /** why a poll of these tables is refused now, or null when it would start (src/duck/sync.ts pollRefusal, the check
     *  `poll` refuses with): `POST /api/sync` answers it at once, before any sync starts */
    refused: (sources: string[]) => PollRefused | null;
    /** the tables among these held by their entry, looked at again on the database first (src/duck/sync.ts
     *  `lookAtHeld`): a hold the database fixed is let go before `refused` is asked (absent: a run that holds none) */
    lookAtHeld?: (sources: string[]) => Promise<void>;
    /** where the replication stream is (src/duck/sync.ts streamStatus): null outside replication mode; `refresh: false`
     *  never reaches the database (the position and the slot as last read) */
    stream: (o?: { refresh?: boolean }) => Promise<StreamStatus | null>;
    /** the disk the copy's file is on: free, and what the first syncs running are projected to add (src/duck/sync.ts diskStatus) */
    disk: () => DiskStatus;
    /** what queries may spill into now (src/duck/store.ts `spillLimitBytes`), and whether MASON_SPILL_LIMIT sets it: the
     *  room an add keeps beside a table (src/duck/disk-fit.ts). Absent: an add's disk is not checked */
    spill?: () => { limitBytes: number; set: boolean };
    /** what the run measured of a table, for mason add's estimate of a poll's cost (src/duck/sync.ts measured) */
    measured?: (table: string) => PollMeasure | null;
    /** the Postgres listener's requests (src/duck/requests.ts, `_mason.requests`): mason status and mason logs --requests */
    requests: Pick<RequestLedger, "page" | "slow" | "refused" | "unsupported" | "summary" | "window" | "clients" | "slowest" | "durationsBy" | "days" | "lastUsed">;
    /** the sync's failures and notable events (src/duck/events.ts, `_mason.sync_events`): mason logs --events, mason status */
    events: Pick<SyncEvents, "recent" | "days">;
    /** usage over time (src/duck/usage.ts, `_mason.usage`): mason usage */
    usage: Pick<UsageSampler, "samples" | "copySizes" | "lastMeasure" | "days" | "sampleSeconds" | "statementTotals" | "lastDurations">;
    /** the run's restarts, as its supervisor records them in `.mason/restarts.json` (src/cli/supervise.ts readRestarts:
     *  a file that cannot be read throws, said as the request's failure); merged with the events */
    restarts: () => Restart[];
    /** the JSON paths stored as columns of the copies, and how far each is (src/duck/kept.ts): mason status */
    jsonPaths?: () => KeptPathStatus[];
    /** the generated tables (src/duck/generated.ts): mason status's `generatedTables` */
    generated?: () => GeneratedStatus[];
    /** what the synced data holds of each table, as a start reads it, and the tables added with their columns (src/duck/
     *  reread.ts `StoredFacts`, `Sync.storedFacts`): `/api/state?storage=1`, which `mason upgrade --check` reads. Absent:
     *  a run that does not say */
    storage?: () => Promise<StoredFacts> };
}

/** the request log's shapes (src/duck/requests.ts), as mason status reads them */
export type { RefusedQuery, SlowQuery } from "../duck/requests.ts";

/** `/api/state` `users`: how many users exist now (not removed: `isActive`), or why the list cannot be read. */
export function usersFact(file: string): { active: number } | { error: string } {
  const r = readUsers(file);
  return "problem" in r ? { error: r.problem } : { active: r.users.filter(isActive).length };
}

/**
 * The run's state, in the shape mason status / wait read (`RunState`, src/cli/commands.ts): each table of the database,
 * added or not, and each added one's copy as the sync has it, so `mason wait` is ready exactly when every added table is
 * copied. LEAN unless `columns` is asked: each table's columns are most of its bytes (800 tables of 50 columns, 3.4 MB
 * with them, 0.3 MB without), and the page polls the state every 2 s for none of them — its Columns… form reads one
 * table's on opening (`GET /api/tables/<table>/columns`, `tableColumns`); `mason status --json` asks with them
 * (`?columns=1`), its shape unchanged. One computation either way: the columns are left out, never built apart.
 */
/** THE RUN'S SYNCS BY HAND (src/cli/sync-by-hand.ts), one registry a run: what `POST /api/sync` starts and `/api/state`
 *  says of each table */
const byHandOf = new WeakMap<RunContext, SyncsByHand>();

/** What a sync asked of a table already syncing says after what is happening (`busy`, issue 1039): nothing went wrong,
 *  and there is nothing to do but follow it. Every `busy` answer of `POST /api/sync` carries it as its `fix`. */
export const BUSY_FIX = "Mason never starts a second sync beside it.";

/** A SYNC ASKED OF A TABLE ALREADY SYNCING BY HAND (issue 1007): what is happening, when it started, and where to follow
 *  it — `mason status`, which the command says; the page says the table's row, in its own words. Worded as progress,
 *  never as a failure to start a sync (the owner, on issue 1039). */
export function busyFailure(tables: readonly string[], running: SyncByHand, now = Date.now()): Failure {
  const busy = tables.filter((t) => running.tables.includes(t));
  const one = busy.length === 1;
  return { code: "busy", message: `${busy.join(", ")} ${one ? "is" : "are"} already syncing. ${one ? "It" : "The sync"} started ${agoText(running.startedAt, now)}.`,
    fix: BUSY_FIX,
    next: [["mason status", "when each table was last synced"]] };
}
function syncsOf(ctx: RunContext): SyncsByHand {
  let s = byHandOf.get(ctx);
  if (s === undefined) { s = new SyncsByHand(); byHandOf.set(ctx, s); }
  return s;
}

export function runState(ctx: RunContext, copies: readonly CopyState[], stream: StreamStatus | null, now = Date.now(), { columns = false }: { columns?: boolean } = {}): unknown {
  const folder = ctx.folder();
  const sources = ctx.sources();
  const by = new Map(copies.map((c) => [c.source, c]));
  const project = folder && fs.existsSync(folder) ? projectFingerprint(folder) : null;
  const facts = ctx.facts();
  const repl = ctx.replication();
  const bytes = fileBytes(ctx.duck.file);
  const disk = ctx.duck.disk();
  // an entry the run neither takes nor holds (a new one it cannot take, issue 1074) is no added table: it is said among
  // the run's warnings, and never waited for as a first sync
  const taken = sources.tables === undefined ? null : new Set(sources.tables.map((x) => x.source));
  // A TABLE THE RUN SYNCS OR HOLDS THAT THE CATALOG NO LONGER NAMES (issue 1199: renamed, moved to another schema or
  // dropped on the database) is still listed, as the run took it, with its hold on its line: left out, mason status
  // counted it out of the added tables and said every one was synced while its changes were missing
  const named = new Set(facts.tables.map((t) => t.source));
  const listed: SourceTable[] = [...facts.tables, ...(sources.tables ?? []).filter((x) => !named.has(x.source))
    .map(({ replicaIdentity, ...x }): SourceTable => ({ comment: null, ...x, ...(replicaIdentity !== undefined ? { replicaIdentity } : {}) }))];
  const tables = listed.map((t) => {
    const c = by.get(t.source), entry = taken === null || taken.has(t.source) ? sources.file?.tables.find((e) => e.table === t.source) : undefined;
    const byHand = syncsOf(ctx).of(t.source);
    const { columns: cols, ...catalog } = catalogTable(t, entry);
    // WHAT IS SYNCED NOW (issue 977): the synced data's own columns, while its columns changed on the database and it is
    // read again whole — and then the columns that whole read syncs (`columnsPending`), the run's own
    const synced = entry !== undefined && c?.syncedColumns !== undefined ? c.syncedColumns : null;
    const next = sources.tables?.find((x) => x.source === t.source)?.columns.map((x) => x.name) ?? null;
    const pending = synced !== null && next !== null && next.join("\0") !== synced.join("\0") ? next : null;
    return {
      ...catalog, ...(synced !== null ? { addedColumns: synced } : {}), ...(pending !== null ? { columnsPending: pending } : {}), ...(columns ? { columns: cols } : {}),
      // how many columns it has, in the lean state too: the page's "5 of 12 columns" on an added table's row
      columnCount: cols.length,
      // an added table's entry as the sources file says it — `columns:` (null: every column but `exclude:`), `exclude:`,
      // `key:` (null: its primary key) — and the columns every column leaves out of it (`mason add <table>` with no
      // --columns: the secret-looking ones), so the page's column form ticks what the file says, or says the form cannot.
      // `sync:` is its own as the file writes it (`poll 1h`), or null when it follows the file's for all tables
      // (`source.sync`): the page's Sync column says which (issue 1217)
      ...(entry !== undefined ? { entry: { columns: entry.columns, exclude: entry.exclude, key: entry.key, sync: entry.sync == null ? null : syncText(entry.sync) },
        everyColumnLeavesOut: everyColumnLeavesOut(t, entry.key) } : {}),
      // a table the sync has not reached is waiting for its copy (no copy yet), never "copying 0"
      // a copy in a retired layout (src/duck/sync.ts RETIRED_LAYOUT) serves until it is copied again: done, and said
      copy: c && c.phase !== "waiting" ? { phase: (c.phase === "copied" ? "done" : c.phase === "failed" ? "failed" : "copying") as "copying" | "done" | "failed",
        rowsCopied: c.phase === "copied" ? c.rows ?? 0 : c.rowsSoFar ?? 0, updatedAt: c.copiedAt ?? "",
        // while its chunks are read: the chunks done and reading, the measured rate, the time left (src/duck/sync.ts
        // copyProgressNow), so mason wait and status move between two commits
        ...(c.phase === "copying" && c.progress !== undefined ? { progress: c.progress } : {}),
        ...(c.phase === "copied" && c.retired !== undefined ? { retired: c.retired } : {}),
        // its space and its last compaction (src/duck/sync.ts Compaction), said on its line (compactionWords)
        ...(c.phase === "copied" && c.compaction !== undefined ? { compaction: c.compaction } : {}) } : null,
      // its sync's error, whatever its phase: a copied table whose poll, catch-up, stream or publication check failed
      // carries it on its own row, as its sync's state says failed (issue 100)
      error: c?.error ?? null,
      // ITS WHOLE SYNC WAITS for an open transaction on the database (issue 1066): why, and when that was last checked —
      // a wait, never its error (src/duck/sync.ts `RewriteWait`)
      ...(c?.syncWaits !== undefined ? { syncWaits: c.syncWaits } : {}),
      // how the run keeps the copy current NOW, as the sync derives it once (src/duck/sync.ts KeptCurrent, `keptOf`): its
      // sync and when it was last synced, what mason status and the stream's tables say, and EXPLAIN says over the wire
      ...(c?.kept ? { kept: c.kept } : {}),
      ...(c ? { duck: { rows: c.rows, bytes: c.bytes, seconds: c.seconds, copiedAt: c.copiedAt, error: c.error } } : {}),
      // an added table's sync: synced, syncing, catching-up, behind, failed or waiting (src/cli/readiness.ts syncStateOf), when it was last
      // brought current, how long that took and by what, and how old that is now
      ...(c !== undefined || entry !== undefined ? { sync: tableSync(c, now) } : {}),
      // an added table: why `mason sync <table>` (the page's Sync now) is refused now, in its own words, or null when it
      // would run — the sync's one check, which pollNow refuses with (src/duck/sync.ts syncRefusal); one the sync does not
      // hold yet (just added), pollNow's not_found
      ...(c !== undefined || entry !== undefined ? { syncRefusal: c !== undefined ? c.syncRefusal ?? null : notAddedRefusal(t.source, copies.map((x) => x.source)).message } : {}),
      // its last sync asked by hand in this run (mason sync, the page's Sync now; src/cli/sync-by-hand.ts): syncing,
      // then what it did or why it failed — `POST /api/sync` answers as it starts, and the page follows it here
      ...(byHand !== null ? { syncByHand: byHand } : {}),
      // HOW FAR THAT SYNC BY HAND IS, while it runs (issue 1173): its rows counted as they arrive, and a share only where a
      // total is known (src/cli/readiness.ts syncProgressOf) — mason status and the page render it, never the old full bar
      ...(byHand?.state === "syncing" ? { syncProgress: syncProgressOf(byHand.startedAt, c?.polling, now) } : {}),
      // THE RUN'S OWN SYNC OF IT RUNNING NOW, and since when (issue 1011): `copy` its whole read (a first sync, or read
      // again whole), `catch-up` the one poll after it — the page's Sync events lists it while it runs. A compaction is
      // no sync of the database's rows, and is not said here
      ...(c?.rebuilding !== undefined && c.rebuilding !== "compact" && c.rebuildingSince !== undefined
        ? { rebuilding: { kind: c.rebuilding, startedAt: c.rebuildingSince } } : {}),
      // SHORT OF DISK (issue 1075), as numbers: its first sync stopped short by the backstop, or the estimate it was added
      // anyway with while that sync is not in (`addedAnyway`)
      ...(entry !== undefined && addedAnyway(ctx, t.source, c) !== undefined ? { diskShort: addedAnyway(ctx, t.source, c)! } : {}),
    };
  });
  return {
    // what mason wait waits on and mason status prints last (src/cli/readiness.ts): said by the run, so the page and the
    // commands say one thing
    readiness: readiness({ tables }),
    // the run serves the web page (mason ui): mason status prints its URL, or on a server how it is opened
    ui: ctx.page,
    // mason serve's run: the page's words for a tunnel that closed, and for the Postgres URL's host, follow from it
    served: ctx.served === true,
    // why the page offers no Add or Remove, or null: the project's files deployed read-only (MASON_PROJECT_READONLY), or
    // a server's project folder mounted read-only — a control that can only fail is not offered
    // and which reason it is (`deployed`, `unwritable`: a deploy is the way out, and the page links to how; `unknown`)
    ...sourcesReadOnlyFacts(sourcesReadOnly(ctx, sources.file?.file ?? null)),
    // why the page offers no control that changes anything (MASON_UI_READ_ONLY=1, src/cli/ui-read-only.ts), or null:
    // every change it would send is refused
    pageReadOnly: ctx.pageReadOnly === true ? PAGE_READ_ONLY_WHY : null,
    // what that page may still change (MASON_UI_READ_ONLY_ALLOW: `tables`, `users`), [] when nothing or when it is not read-only
    pageReadOnlyAllow: ctx.pageReadOnly === true ? [...(ctx.pageReadOnlyAllow ?? [])] : [],
    // the page's link back to the site that links to it (MASON_UI_BACK_URL, src/cli/ui-back-link.ts), or null
    pageBack: ctx.pageBack ?? null,
    // the sidebar as the host says it (MASON_UI_NAV_*, src/cli/ui-nav.ts): { items, links }, or null
    pageNav: ctx.pageNav ?? null,
    // who is signed in to the host (MASON_UI_ACCOUNT, src/cli/ui-account.ts): { label, url }, or null
    pageAccount: ctx.pageAccount ?? null,
    // where the page sends a person to change a deployed project (MASON_UI_DEPLOY_DOCS_URL, src/cli/ui-deploy-docs.ts):
    // the host's steps, else the README's section
    pageDeployDocs: ctx.pageDeployDocs ?? DEPLOY_DOCS_DEFAULT,
    // the host's card on the Overview (MASON_UI_OVERVIEW_CARD, src/cli/ui-host-view.ts): its path, or null
    pageCard: ctx.pageCard ?? null,
    // the Unix socket the page is served on too (MASON_UI_SOCKET), or null: mason status says it
    pageSocket: ctx.pageSocket ?? null,
    // the header box's label (MASON_UI_TITLE_FILE, src/cli/ui-title.ts): { label, problem } as last read; absent unset
    ...(ctx.pageTitle ? { pageTitle: ctx.pageTitle.last() } : {}),
    // mason serve's MCP endpoint (MASON_MCP_URL), or null: mason status and the Users page say it
    mcp: ctx.mcp ?? null,
    // the address ranges hosted agents' companies publish (src/cli/address-presets.ts): the Users page's Connects from
    addressPresets: presetsForPage(),
    source: { url: maskedUrl(ctx.source.url), host: ctx.source.host, database: ctx.source.database, remote: ctx.source.remote, demo: ctx.demo === true,
      // `replication` while a table's sync is replication (the run streams), else `poll`: each table's own is its kept
      version: facts.versionText, standby: facts.standby, changes: repl !== null ? "replication" : "poll", name: sources.file?.name ?? null, file: sources.file?.file ?? null,
      shownFile: sources.file ? shownPath(ctx.root, sources.file.file) : null,
      ...(ctx.textOrder ? { textOrder: ctx.textOrder } : {}),
      // every table's sync unless its entry says its own: the file's top `sync:`, or the default when it writes none
      sync: { default: syncText(sources.file?.sync ?? DEFAULT_SYNC), written: sources.file?.sync != null,
        // how many entries say a sync of their own, which they keep when this one changes (the page's Sync for all tables)
        own: (sources.file?.tables ?? []).filter((e) => e.sync != null).length },
      ...(repl !== null ? { replication: { slot: repl.slot, publication: repl.publication, owned: repl.owned } } : {}) },
    // a sources file edited into a mistake while the run is up: the run copies what it read last, and says so
    // (its way out once: a problem that names mason stop && mason start already, such as a url: whose .env changed, is not
    // told to fix the file)
    warnings: [...ctx.warnings, ...(sources.problem ? [`${sources.problem} (Mason syncs the tables it read before${sources.problem.includes("mason stop && mason start") ? "" : ". Fix the file, then run mason stop && mason start"})`] : []),
      // a table added anyway though it likely won't fit, until its first sync is in (the backstop's stop is its error)
      ...tables.flatMap((x) => x.diskShort !== undefined && x.diskShort.estimated && x.error === null ? [shortageWarning(x.table, x.diskShort)] : [])],
    folder, project, tables,
    // where a tool connects (the Postgres API's URL, the credentials' place shown, and its psql line): the web page's
    // Connect panel, as mason status --json says it (src/cli/pg-url.ts postgresFacts)
    postgres: postgresFacts(ctx.users),
    // the copies in all: tables added, copied, failed, their rows, the latest sync (the file's size is engine.bytes)
    totals: syncTotals(tables.filter((t) => t.added).length, copies),
    // the run itself: its version, since when it is up, and its supervisor's restarts (ONE reader, restartsFact, which
    // mason status reads with Mason stopped too)
    // keptDays: how long the request log, the events and the usage samples are kept (MASON_HISTORY_DAYS): the page
    // offers a time range past the week only when it is kept
    engine: { file: ctx.duck.file, bytes, keptDays: ctx.duck.requests.days,
      version: ctx.version, startedAt: new Date(ctx.startedAt).toISOString(), uptimeSeconds: Math.max(0, Math.round((now - ctx.startedAt) / 1000)),
      restarts: restartsFact(ctx.home, ctx.duck.restarts) },
    // the disk under the copy: free where its file is (the sync's own measure, the one a copy is held to), the file
    // (engine.bytes), and what the first syncs running are projected to add (copyDiskProjection) — mason status says it
    // the sessions logged in now, by user and client (the listener's own, in memory): mason status says how many
    sessions: ctx.listener.openSessions(),
    // how many users exist (mason user's, not removed): the web page's Getting started is done once one does (the owner,
    // 2026-11-13); a list that cannot be read says why, never 0
    users: usersFact(ctx.users.file),
    // and what queries may spill into now: the room an add keeps beside a table (src/duck/disk-fit.ts)
    disk: { path: disk.path, freeBytes: disk.freeBytes, copyBytes: bytes, projectedBytes: disk.projectedBytes, ...(ctx.duck.spill ? { reserveBytes: ctx.duck.spill().limitBytes } : {}),
      ...(disk.error !== undefined ? { error: disk.error } : {}) },
    jsonPaths: ctx.duck.jsonPaths?.() ?? [],
    generatedTables: ctx.duck.generated?.() ?? [],
    // the roles file as the listener reads it now: its roles by name, and what is wrong with it (every statement of a
    // session with a role is refused while there is)
    ...(ctx.roles ? { roles: rolesState(ctx.roles()) } : {}),
    // the share open now (mason share): where, who, and what was refused there; nothing in it logs anyone in
    share: ctx.shares?.state() ?? null,
    // the last share that ended and why: a page that held it says so (null before any, and on a server)
    shareEnded: ctx.shares?.ended ?? null,
    // replication mode: where the stream is, its lag and what it applied (mason status and wait render it, streamLines)
    ...(stream !== null ? { stream } : {}),
  };
}

/**
 * Why the run could not write its sources file now, or null — ONE fact for the page and `mason status --json`, computed
 * here: first the project's own word (src/cli/project.ts `projectWriteState`, the authority every edit asks, so the page
 * offers no Add or Remove exactly when `/api/pick` and `/api/remove` would refuse them); then, on a server, a file it
 * cannot write (a folder mounted read-only). `mason start`'s file is the developer's, and never asked of the disk.
 */
function sourcesReadOnly(ctx: RunContext, file: string | null): { text: string; kind: SourcesReadOnlyKind } | null {
  const state = projectWriteState(ctx.root, process.env);
  if (state !== null) return { text: `${sentence(state.refusal.message)}${state.refusal.fix ? ` ${sentence(state.refusal.fix)}` : ""}`, kind: state.kind };
  if (ctx.served !== true || file === null) return null;
  try { fs.accessSync(file, fs.constants.W_OK); return null; }
  catch (e) {
    return { text: `The sources file cannot be written on this server (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}). Commit a change to it in your project, and deploy it.`, kind: "unwritable" };
  }
}

/** `RunState.sourcesReadOnly` and `sourcesReadOnlyKind`, both null when the run may write its sources file */
const sourcesReadOnlyFacts = (r: { text: string; kind: SourcesReadOnlyKind } | null): Pick<RunState, "sourcesReadOnly" | "sourcesReadOnlyKind"> =>
  ({ sourcesReadOnly: r?.text ?? null, sourcesReadOnlyKind: r?.kind ?? null });

/** a failure's clause as a sentence of its own, for a reader of prose (the page's note, `mason status --json`) */
const sentence = (clause: string): string => `${clause.charAt(0).toUpperCase()}${clause.slice(1)}${/[.!?]$/.test(clause) ? "" : "."}`;

/** the synced data's size, its write-ahead log's included (src/duck/file-bytes.ts, the one reader), or null where it
 *  cannot be read (the run's own DuckDB file: it exists while the run does) */
function fileBytes(file: string): number | null {
  try { return syncedDataBytes(file); } catch { return null; }   // a size is a nicety of mason status: unknown, not an error
}

/** `RunState.roles` (src/cli/commands.ts): the file, the roles it names and what is wrong with it now */
export const rolesState = (r: RolesLive): NonNullable<RunState["roles"]> & { all: string[] } => {
  const attributes = Object.fromEntries([...r.grants.values()].filter((g) => g.attributes !== undefined).map((g) => [g.name, Object.fromEntries(g.attributes!)]));
  const wheres = Object.fromEntries([...r.grants.values()].filter((g) => g.filters !== undefined).map((g) => [g.name,
    [...g.filters!.values()].flatMap((f) => f.where === undefined ? [] : [{ table: f.table, at: f.at, where: f.where.text }])]));
  return { file: r.file, roles: [...r.grants.keys()], problem: r.problem, default: r.default, all: [...r.grants.values()].filter((g) => g.all).map((g) => g.name),
    ...(Object.keys(attributes).length > 0 ? { attributes } : {}), ...(Object.keys(wheres).length > 0 ? { wheres } : {}) };
};

/**
 * A read of the database's tables as they are now, for what acts on them: true once there is one, else its failure
 * answered (503: the run is up, the database's tables could not be read just now) and false. The read's number is said
 * in the answer's `x-mason-catalog-read` header, and, while it still runs, as `catalogRead` beside the failure: the
 * command (and the page) asks again carrying it, and waits on the same read, never a new one.
 */
async function readNow(ctx: RunContext, req: http.IncomingMessage, res: http.ServerResponse): Promise<boolean> {
  if (ctx.factsNow === undefined) return true;
  const said = req.headers[CATALOG_READ_HEADER];
  const carried = typeof said === "string" && /^[1-9][0-9]{0,15}$/.test(said) ? Number(said) : null;
  const r = await ctx.factsNow(carried);
  res.setHeader(CATALOG_READ_HEADER, String(r.read));
  if (r.failure !== null) sendFailure(res, 503, r.failure, r.running ? { catalogRead: r.read } : {});
  return r.failure === null;
}

async function state(ctx: RunContext, columns = false, show = true): Promise<unknown> {
  // what the commands and the page show of the database is as of about a minute ago at most (issue 890), never waited
  // for past a moment (the review of PR 900, B1: a read held by a lock left the run answering nothing). `show` false:
  // the request read the database itself just now (an add, a remove: `readNow`), and its answer's state is that read,
  // never a second one (the review at 0d5a63fc, B2)
  if (show) await ctx.freshFacts?.();
  // the stream first: asking where it is looks at the replicated tables' names (issue 1208), and a table found dropped
  // or made again is then said as such in the copies read after it
  const stream = await ctx.duck.stream();
  return runState(ctx, ctx.duck.copies(), stream, Date.now(), { columns });
}

/**
 * `GET /api/tables/<table>/columns`: one table's columns as the state says them with `?columns=1` (sources.ts
 * catalogTable: name, type, nullable, comment, references) — what the page's Columns… form ticks, read when it opens.
 * A table the catalog lacks (dropped since the run read it) is a 404 in the failure shape.
 */
export function tableColumns(ctx: RunContext, table: string): { table: string; columns: CatalogColumn[] } {
  const t = catalogTableOf(ctx, table);
  return { table: t.source, columns: catalogTable(t, undefined).columns };
}

/** A table of the catalog this run read, or the 404 for one it does not have. */
function catalogTableOf(ctx: RunContext, table: string): SourceTable {
  const t = ctx.facts().tables.find((x) => x.source === table);
  if (t === undefined) {
    const message = `the database has no table ${JSON.stringify(table)} this user can read`;
    throw new Refusal(404, message, { message, code: "not_found", why: "it was dropped since Mason read the catalog, or never was", next: [["mason tables", "the tables it has, as this user reads them"]] });
  }
  return t;
}

/** What Live is when the run cannot read the database's checks: refused, never assumed (fail closed). */
const NO_LIVE_CHECKS: LiveCheck = { name: "database", state: "refused", detail: "this run cannot read the database's checks for logical replication: mason doctor checks the database" };

/**
 * `GET /api/tables/<table>/sync` (the web page's Sync choice, src/cli/sync-choice.ts): the table's sync now, what each
 * poll offered costs the database, and Live's checks — the database's read now, over one connection (`live`: one check
 * at a time for the whole run). Read when the choice opens, never with `/api/state`.
 */
export async function tableSyncChoice(ctx: RunContext, table: string, live: Live): Promise<SyncChoice> {
  const t = catalogTableOf(ctx, table);
  const file = ctx.sources().file;
  const c = syncChoice(t, file, ctx.duck.measured?.(t.source) ?? null, liveOf(await live([{ table: t, columns: liveColumns(t, file) }]), t.source));
  // where a publication is what refuses Live: the offer to name one, or why not here (issue 1247)
  const name = file === null ? null : nameOffer(c.live.checks, file, ctx.root);
  return name === null ? c : { ...c, live: { ...c.live, name } };
}

/**
 * WHETHER THE PAGE OFFERS TO NAME A PUBLICATION (issue 1247), beside Live's checks: only where a publication is what
 * refuses Live (Mason cannot make its own on a standby, or for a table its user does not own; a named one that lacks a
 * table or does not exist), else null. Allowed where the sources file may be written and names no publication or a
 * literal one; else why not, and what to change (a variable, a project deployed read-only).
 */
function nameOffer(checks: readonly LiveCheck[], file: Pick<SourceFile, "publication">, root: string): PublicationOffer["naming"] | null {
  if (!checks.some((c) => c.state === "refused" && c.name === "publication")) return null;
  return namingAllowed(file, root);
}

/** Whether the name may be written here: the project's files writable (`projectWriteRefusal`) and the publication not
 *  read from a variable (`namingRefusal`). */
function namingAllowed(file: Pick<SourceFile, "publication">, root: string): PublicationOffer["naming"] {
  const readOnly = projectWriteRefusal(root, process.env);
  if (readOnly !== null) return { allowed: false, message: readOnly.message, fix: readOnly.fix ?? "change the sources file where the project is committed, then deploy" };
  const r = namingRefusal(file, process.env);
  return r === null ? { allowed: true } : { allowed: false, ...r };
}

/** One read of the database for the publications, in the run's one turn with Live's checks. */
type OnSource = <T>(work: (pg: PgConnection) => Promise<T>) => Promise<T>;
const NO_PUBLICATIONS = new Refusal(409, "this run cannot read the database's publications (the demo database has no change log)");

/** `/api/publication` (issue 1247): see its route. */
async function publicationRoute(ctx: RunContext, method: string, url: URL, req: http.IncomingMessage, res: http.ServerResponse, onSource: OnSource): Promise<void> {
  const read = ctx.readSource();
  if ("message" in read) throw new Refusal(409, `${read.message}${read.why ? `\n${read.why}` : ""} — fix it first`);
  const project = ctx.publications?.project;
  if (project === undefined) throw NO_PUBLICATIONS;
  const own = ownPublication(project, read.name);
  const catalog = ctx.facts().tables;
  const tables = publishedTables(read, catalog);
  const now = namedPublication(read, process.env);
  if (method === "GET" && !url.searchParams.has("name")) {
    const offer = await onSource((pg) => readOffer(pg, { file: read, project, catalog, now, env: process.env }));
    sendJson(res, 200, { ...offer, naming: namingAllowed(read, ctx.root) });
    return;
  }
  const asked = method === "GET" ? url.searchParams.get("name") : (JSON.parse(await readBody(req, 4 * 1024)) as { name?: unknown } | null)?.name;
  if (typeof asked !== "string") throw new Refusal(400, "send { name }: the publication's name");
  const problem = publicationNameProblem(asked, own);
  if (problem !== null) throw new Refusal(400, problem, { message: problem, code: "usage", fix: "name a publication the tables' owner made, or one they are about to make" });
  // what reading it costs a run that streams already: the slot made again, each replicated table read once whole
  const price = switchPrice(ctx.replication(), asked, project, read, catalog);
  if (method === "GET") {
    const check = await onSource((pg) => checkPublication(pg, asked, tables));
    sendJson(res, 200, { name: asked, check, switch: price, naming: namingAllowed(read, ctx.root), file: read.file });
    return;
  }
  // the name written through the one writer (it refuses a variable's publication, a project deployed read-only)
  const saved = setPublication(sourceOnDisk(ctx), asked, own, process.env);
  if (!saved.already) ctx.log(`named publication ${saved.publication} in ${shownPath(ctx.root, saved.file)}`);
  // the run reads the file again, and the publication named from then on (src/cli/dev.ts `added`)
  ctx.sourcesChanged([]);
  const check = await onSource((pg) => checkPublication(pg, asked, tables));
  sendJson(res, 200, { saved, check, switch: saved.already ? null : price });
}

/** Every table the sources file names that the catalog has, with the columns its entry syncs: what Live for all tables
 *  asks the database's checks of (a table the catalog lacks is said by `planSyncForAll`). */
function liveAsks(ctx: RunContext, file: SourceFile): LiveAsk[] {
  const tables = ctx.facts().tables;
  return file.tables.flatMap((e) => { const t = tables.find((x) => x.source === e.table); return t === undefined ? [] : [{ table: t, columns: copiedColumns(t, e) }]; });
}

/** The database's checks for some tables and the columns each entry syncs, in one pass, one pass at a time for the run
 *  (`oneAtATime`). */
type Live = (asked: readonly LiveAsk[]) => Promise<LiveVerdict>;

/**
 * A SWITCH TO `sync: replication` SAVED WHILE THE RUN IS UP, held to the database's checks AGAIN, now (issue 840: a
 * database that changed since the page read them is refused at save): the refusal `mason start` words
 * (`liveReadinessFailure`), or null. Not asked of a table logical replication cannot carry (`mason add` refuses it in
 * its own words), nor of one whose sync is replication already (nothing switches), nor by a run that cannot read the
 * checks (a test's: `mason start` holds the file to them).
 */
async function liveRefusal(ctx: RunContext, at: EditTarget, table: string, columns: readonly string[], key: readonly string[] | null, o: { sync: AskedSync; keep: boolean },
  live: Live): Promise<Failure | null> {
  if (ctx.liveChecks === undefined) return null;
  const t = ctx.facts().tables.find((x) => x.source === table);
  const was = at.parsed.tables.find((e) => e.table === table);
  if (t === undefined || unreplicable(t) || (was !== undefined && effectiveSync(at.parsed, was).sync.mode === "replication")) return null;
  // THE ENTRY THIS EDIT WILL WRITE, decided as `mason add` decides it (`plannedEntry`; a refusal of it is the edit's own,
  // in its words): a named publication is held to the columns that entry syncs, never to the file's entry of before (none,
  // for a table not added: every column) — a review finding: `--columns id,status` under a publication listing those two
  // was refused for missing the column it leaves out
  const entry = plannedEntry(at.parsed, catalogOf(ctx), t, columns, key, o).entry;
  const refused = liveOf(await live([{ table: t, columns: copiedColumns(t, entry) }]), t.source).filter((c) => c.state === "refused");
  if (!refused.length) return null;
  return liveReadinessFailure({ refused: refused.map((c) => ({ name: c.name, ok: false, detail: c.detail, ...(c.sql !== undefined ? { sql: c.sql } : {}) })), warnings: [] },
    [entryName(table)], shownPath(ctx.root, at.file), ctx.source.database);
}

/** `f` run one call at a time, each after the one before has ended (however it ended): the database's checks are a
 *  connection each, and a page — or several — never opens two at once. */
function oneAtATime<A, R>(f: (a: A) => Promise<R>): (a: A) => Promise<R> {
  let last: Promise<unknown> = Promise.resolve();
  return (a) => {
    const p = last.then(() => f(a));
    // the next waits for this one, whether it failed or not: its failure is its own caller's answer
    last = p.then(() => true, () => false);
    return p;
  };
}

/**
 * WHAT A USAGE SAMPLE READS OF THE RUN (src/duck/usage.ts): `/api/state` at that moment, never a second computation of
 * any of it — the copy file's bytes (`engine.bytes`), `totals`, the stalest added table's `sync.ageSeconds`, the
 * stream's `lag` and its slot's `walHeldBytes`, the bytes free under the copy (`disk.freeBytes`), the sessions open (`sessions.open`), the copies served, and
 * the copies by phase (`phaseCounts`, the count `/healthz` says) for `GET /metrics`.
 */
export async function usageFacts(ctx: RunContext, now = Date.now(), { refresh = true }: { refresh?: boolean } = {}): Promise<UsageFacts> {
  // the stream first, as `/api/state` reads it (issue 1208)
  const stream = await ctx.duck.stream({ refresh });
  const copies = ctx.duck.copies();
  const s = runState(ctx, copies, stream, now) as { totals: SyncTotals; engine: { bytes: number | null }; disk: { freeBytes: number | null }; sessions: { open: number };
    tables: Array<{ added: boolean; sync?: SyncFacts }>; stream?: StreamStatus };
  const ages = s.tables.flatMap((t) => (t.added && t.sync?.ageSeconds != null ? [t.sync.ageSeconds] : []));
  const slot = s.stream?.slotWal;
  return { copyBytes: s.engine.bytes, totals: s.totals, oldestSyncSeconds: ages.length ? Math.max(...ages) : null, streamLag: s.stream?.lag ?? null,
    copied: copies.filter((c) => c.phase === "copied").map((c) => c.source), slotWalHeldBytes: slot !== undefined && "walHeldBytes" in slot ? slot.walHeldBytes : null,
    diskFreeBytes: s.disk.freeBytes, sessionsOpen: s.sessions.open, tables: phaseCounts(copies),
    streamLagReadAt: s.stream !== undefined && "lsn" in s.stream.database ? s.stream.database.at : null,
    slotWalReadAt: slot !== undefined && "walHeldBytes" in slot ? slot.at : null };
}

/**
 * WHAT `GET /metrics` READS OF THE RUN (src/cli/metrics.ts, `mason serve`'s health port): a usage sample's own facts
 * (`usageFacts`, above: no number computed a second way), the statements since the process started as the sampler counts
 * them as they are recorded (`statementTotals`), and the last sample's p50 / p95 (`lastDurations`).
 *
 * A SCRAPE NEVER REACHES THE SOURCE (the review of PR 50: the endpoint takes no credential, so its rate is anyone's):
 * the stream's position and the slot are read as cached (`refresh: false`), never asked of the database; the sampler
 * keeps them fresh once a minute, and a number read longer ago than `FRESH_SAMPLES` samples is said as unknown
 * (`freshSeconds`, src/cli/metrics.ts).
 */
export async function metricsFacts(ctx: RunContext, now = Date.now()): Promise<Omit<RunMetrics, "uptimeSeconds">> {
  return { usage: await usageFacts(ctx, now, { refresh: false }), statements: ctx.duck.usage.statementTotals(), durations: ctx.duck.usage.lastDurations(),
    uiErrors: ctx.uiErrors?.total ?? null, at: now, freshSeconds: FRESH_SAMPLES * ctx.duck.usage.sampleSeconds };
}

/** A `since` / `until` of a query string, read by the one time grammar (src/cli/request-filter.ts timeOf), as an ISO time. */
function timeParam(key: string, text: string, now: number): string {
  const t = timeOf(key, text, now);
  if (typeof t !== "string") throw new Refusal(400, t.message, t);
  return t;
}

/** why `lastUsedAt` is null in a `GET /api/users` that did not ask for it */
const LAST_USED_NOT_ASKED = "not asked: GET /api/users?lastUsed=1 reads it from the request log";

const DAY_S = 86_400;

/**
 * `GET /api/usage?since=&until=&step=`: the samples from `since` (default an hour ago) until `until` (default
 * now), oldest first; with `step` (seconds, at least a sample's interval) re-bucketed in one query, each count summed and
 * each level at its highest — but the p50 and p95 of a point of more than a minute are its statements', read from the
 * request log by when each started (`durationsBy`). And each copy's own bytes as last measured, when they were last
 * measured (`sizedAt`), the write-ahead log's bytes now (`walBytes`), each served copy with no size and why
 * (`unsized`), how often a sample is taken, and the days kept. `mason usage --json` is this.
 */
export async function usage(ctx: RunContext, q: URLSearchParams, now = Date.now()): Promise<{ since: string; until: string; stepSeconds: number | null; sampleSeconds: number;
  keptDays: number; samples: UsageSample[]; copySizes: CopySize[]; sizedAt: string | null; walBytes: number | null; unsized: UnsizedTable[] }> {
  const time = (k: "since" | "until", fallback: number): string => {
    const text = q.get(k);
    if (text === null) return new Date(fallback).toISOString();
    return timeParam(k, text, now);
  };
  const since = time("since", now - 3_600_000), until = time("until", now);
  if (since >= until) throw new Refusal(400, `since (${since}) must be before until (${until})`);
  const u = ctx.duck.usage;
  const stepText = q.get("step");
  const step = stepText === null ? null : Number(stepText);
  if (step !== null && (!Number.isInteger(step) || step < u.sampleSeconds || step > u.days * DAY_S)) {
    throw new Refusal(400, `step is a whole number of seconds, ${u.sampleSeconds} (a sample's interval) to ${u.days * DAY_S} (the ${u.days} days kept), not ${JSON.stringify(stepText)}`);
  }
  const read = await u.samples({ since, until, ...(step === null ? {} : { stepSeconds: step }) });
  // a point of more than a minute: its p50 and p95 are its statements', from the request log (`durationsBy`), never
  // the highest of its minutes' (a sample keeps its minute's alone)
  const durations = step !== null && step > u.sampleSeconds ? await ctx.duck.requests.durationsBy(since, until, step) : null;
  const samples = durations === null ? read : read.map((s) => {
    const d = durations.get(Date.parse(s.at));
    return { ...s, durationP50Ms: d?.p50 ?? null, durationP95Ms: d?.p95 ?? null };
  });
  // why a served table has no size (issue 883): the rule is the sampler's module's (`unsizedTables`), read once here for
  // mason usage and the Tables page alike. IN THIS ORDER, so no moment between two reads makes a false "in-log": the
  // measure before the sizes (a measure that lands after it adds sizes, never takes one away), and the log before the
  // file's stamp (a checkpoint after the log is read changes the stamp). A stat each, never a checkpoint to measure
  const measure = u.lastMeasure();
  const copySizes = await u.copySizes();
  const wal = walBytes(ctx.duck.file), stamp = fileStamp(ctx.duck.file);
  return { since, until, stepSeconds: step, sampleSeconds: u.sampleSeconds, keptDays: u.days, samples, copySizes,
    sizedAt: measure?.at ?? null, walBytes: wal, unsized: unsizedTables(ctx.duck.copies(), copySizes, measure, { wal, fileStamp: stamp }) };
}

/**
 * `GET /api/activity?since=`: what the Postgres API answered from `since` on (default an hour ago; the one time grammar,
 * src/cli/request-filter.ts `timeOf`), for the Usage page's time range — the window's statements (src/duck/requests.ts
 * `window`), who sent them (`clients`: a row per user and client, the 50 with the most statements; `clientsTotal`:
 * how many clients and sessions in all) and the slowest that completed (`slowest`); and the
 * days the request log keeps. Read once per range chosen, every 5 s while the range is Now.
 */
export async function activity(ctx: RunContext, q: URLSearchParams, now = Date.now()): Promise<{ since: string; window: QueryWindow; clients: ClientActivity[];
  clientsTotal: { clients: number; sessions: number }; slowest: LedgerRequest[]; keptDays: number }> {
  const sinceText = q.get("since");
  const since = sinceText === null ? new Date(now - 3_600_000).toISOString() : timeParam("since", sinceText, now);
  const r = ctx.duck.requests;
  const [window, who, slowest] = await Promise.all([r.window(since, now), r.clients(since), r.slowest(since)]);
  return { since, window, clients: who.clients, clientsTotal: who.total, slowest, keptDays: r.days };
}

/** how many registry entries `/api/unsupported` answers unless `limit` says, and at most */
export const DEFAULT_UNSUPPORTED_LIMIT = 10;
export const MAX_UNSUPPORTED_LIMIT = 100;

/**
 * `GET /api/unsupported?since=&limit=`: the statements refused from `since` on (default a day ago; read by the one time
 * grammar, src/cli/request-filter.ts `timeOf`) grouped by the registry entry that refused them (src/duck/requests.ts
 * `unsupported`), the most refused first, `limit` (1 to 100, default 10) of them; and the days the request log keeps.
 * `mason status --json` `unsupported` is this.
 */
export async function unsupported(ctx: RunContext, q: URLSearchParams, now = Date.now()): Promise<{ since: string; unsupported: UnsupportedSql[]; keptDays: number }> {
  const sinceText = q.get("since");
  const since = sinceText === null ? new Date(now - DAY_S * 1000).toISOString() : timeParam("since", sinceText, now);
  const limitText = q.get("limit");
  const limit = limitText === null ? DEFAULT_UNSUPPORTED_LIMIT : Number(limitText);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_UNSUPPORTED_LIMIT) {
    throw new Refusal(400, `limit is a whole number of entries of docs/SQL-SUPPORT.md, 1 to ${MAX_UNSUPPORTED_LIMIT}, not ${JSON.stringify(limitText)}`);
  }
  return { since, unsupported: await ctx.duck.requests.unsupported({ since, limit }), keptDays: ctx.duck.requests.days };
}

/**
 * `GET /api/events?limit=&since=&failed=1&scheduled=1`: the newest `limit` (1 to 10000, default 40) of the sync's events merged with
 * the run's restarts, newest last, from `since` on (`since` and `until` are read everywhere by one grammar, src/cli/request-filter.ts `timeOf`: an age, or an ISO 8601 time with its zone), the failures only with `failed=1`,
 * the scheduled syncs too with `scheduled=1` (src/duck/events.ts `SCHEDULED`: left out otherwise); and the days
 * they are kept. `mason logs --events --json` is this; `mason status --json` `recentErrors` its latest failures.
 */
export async function events(ctx: RunContext, q: URLSearchParams): Promise<{ events: ReturnType<typeof withRestarts>; keptDays: number }> {
  const limit = eventLimit(q.get("limit") ?? undefined, "limit");
  if (typeof limit !== "number") throw new Refusal(400, limit.message, limit);
  const sinceText = q.get("since");
  const since = sinceText === null ? undefined : timeParam("since", sinceText, Date.now());
  const o = { limit, failed: q.get("failed") === "1", scheduled: q.get("scheduled") === "1", ...(since === undefined ? {} : { since }) };
  const found = await ctx.duck.events.recent(o);
  // a record of restarts that cannot be read (issue 847: one an older Mason left empty on a full disk) costs the sync's
  // events nothing: none of it is merged, and why it is unreadable is said where the restarts are (`restartsFact`,
  // /api/state engine.restarts, mason status's Restarts line)
  let restarts: Restart[] = [];
  try { restarts = ctx.duck.restarts(); }
  catch (e) { if (!(e instanceof SyntaxError) && (e as NodeJS.ErrnoException).code === undefined) throw e; }
  return { events: withRestarts(found, restarts, { ...o, days: ctx.duck.events.days }), keptDays: ctx.duck.events.days };
}

/** The sources file as it is on disk now (src/cli/source-edit.ts sourceToEdit) — and the database it names NOW must be
 *  the one this run copies: its catalog is what an edit is checked against. */
function sourceOnDisk(ctx: RunContext): EditTarget {
  const at = sourceToEdit(ctx.folder(), ctx.root, ctx.readSource);
  if (at.read.resolved !== ctx.runUrl) {
    throw new Refusal(409, `${shownPath(ctx.root, at.file)}: url: now names ${maskedUrl(at.read.resolved)} (${at.read.from}), and this run syncs ${maskedUrl(ctx.runUrl)}: ` +
      "mason stop && mason start syncs from the new one, then add or remove the table");
  }
  return at;
}

/** The database this run copies, as an edit is checked against it: the catalog it last read, how it reads changes, and
 *  the room on its disk (`diskRoom`). */
const catalogOf = (ctx: RunContext): EditCatalog => ({ tables: ctx.facts().tables, database: ctx.source.database,
  ...(ctx.duck.measured ? { measured: ctx.duck.measured } : {}), ...(ctx.duck.spill ? { disk: (table: string) => diskRoom(ctx, table) } : {}) });

/** THE TABLES ADDED THOUGH THEY LIKELY WON'T FIT (`/api/pick` with yes), each its shortage as numbers: said on its
 *  state and as a warning until its first sync is in (`addedAnyway`). In memory: a restart starts the sync, whose own
 *  check (the backstop) then says it. */
const ANYWAY = new WeakMap<RunContext, Map<string, DiskShortage>>();
const anywayOf = (ctx: RunContext): Map<string, DiskShortage> => { let m = ANYWAY.get(ctx); if (m === undefined) { m = new Map(); ANYWAY.set(ctx, m); } return m; };

/** A table's shortage of disk (`DiskShortage`, code `disk_short`): its first sync's, stopped short by the backstop, else
 *  the estimate it was added anyway with, while that sync is not in. One reading for the state and its warning. */
function addedAnyway(ctx: RunContext, table: string, c: CopyState | undefined): DiskShortage | undefined {
  if (c?.diskShort !== undefined) return c.diskShort;
  const m = anywayOf(ctx), s = m.get(table);
  if (s !== undefined && c?.phase === "copied") { m.delete(table); return undefined; }
  return s;
}

/**
 * THE ROOM ON THE DISK THE SYNCED DATA IS ON, beside `table` (src/duck/disk-fit.ts): free there (the sync's own
 * `diskFree`, `diskStatus`), what queries may spill into now, and what the first syncs queued or under way, but its own,
 * still need — each estimated whole from the catalog, an upper bound for one already part way. The free space unreadable
 * is said as unknown, never as room.
 */
export function diskRoom(ctx: RunContext, table: string): DiskRoom | { unknown: string } {
  const d = ctx.duck.disk();
  if (d.freeBytes === null) return { unknown: d.error ?? "the free space where the synced data is could not be read" };
  const s = ctx.duck.spill!();
  const facts = new Map(ctx.facts().tables.map((t) => [t.source, t]));
  const synced = new Map((ctx.sources().tables ?? []).map((t) => [t.source, t.columns.map((c) => c.name)]));
  let pendingBytes = 0;
  for (const c of ctx.duck.copies()) {
    const t = facts.get(c.source);
    if (c.source === table || t === undefined || (c.phase !== "waiting" && c.phase !== "copying")) continue;
    pendingBytes += syncedEstimate(t, synced.get(c.source) ?? null);
  }
  return { freeBytes: d.freeBytes, reserveBytes: s.limitBytes, spillSet: s.set, pendingBytes };
}

/**
 * ADD A TABLE: the check-and-write every entrance shares (src/cli/source-edit.ts addEntry), against the file on disk and
 * this run's catalog; the caller tells the run the file changed, and the sync starts the copy.
 */
export function pick(ctx: RunContext, table: string, columns: readonly string[] = ["*"], key: readonly string[] | null = null, o: { sync?: AskedSync; keep?: boolean; yes?: boolean } = {},
  at: EditTarget = sourceOnDisk(ctx)): PickResult {
  return addEntry(at, catalogOf(ctx), table, columns, key, o);
}

/** REMOVE TABLES: the check-and-write every entrance shares (src/cli/source-edit.ts removeEntries); the run then drops their copies. */
export function removeTables(ctx: RunContext, names: readonly string[]): RemoveResult {
  return removeEntries(sourceOnDisk(ctx), catalogOf(ctx), names);
}

/** The HTTP status of a Failure by its code: src/cli/source-edit.ts codeOf the other way round. */
const statusOf = (f: Failure): number => f.code === "usage" ? 400 : f.code === "not_found" ? 404 : f.code === "failed" ? 500 : 409;

/**
 * EVERY ERROR ANSWER: `error`, the sentence a command prints (src/cli/control.ts reads it), and `failure`, the same
 * refusal in the CLI's Failure shape — { code, message, why?, fix?, next: [{ command, what }] }, what `--json` prints
 * — which the web page renders as the CLI does.
 */
export function sendFailure(res: http.ServerResponse, status: number, f: Failure, extra: Record<string, unknown> = {}): void {
  sendJson(res, status, { error: f.message, ...extra, failure: { ...errorJson(f), next: nextJson(f.next) } });
}

/** One file of the web page: its bytes, its content type, and whether its bytes can never change at its path. */
export interface PageFile { body: Buffer; type: string; immutable: boolean }

/**
 * A VENDORED FILE AT A PINNED VERSION (`/vendor/<name>-<x.y.z>/…`, src/web/vendor/README.md): its bytes are that
 * release's for good — a new version is a new folder — so the browser keeps it a year without asking again
 * (`immutable`): a reload re-reads the page's own modules (no-store, as every answer) but not the fonts, uPlot and
 * the icons — measured with the demo: a reload moved 222 KB where the first load moved 520 KB.
 */
const PINNED_VENDOR = /^\/vendor\/[a-z][a-z0-9-]*-\d+\.\d+\.\d+\//;
const IMMUTABLE = "private, max-age=31536000, immutable";

/** THE WEB PAGE'S ROUTES, AND THE FILE EACH IS: the only files the server ever reads for a URL. */
export const PAGE_ROUTES: Readonly<Record<string, readonly [file: string, type: string]>> = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/app.css": ["app.css", "text/css; charset=utf-8"],
  // the shell's shared helpers and one module per page (src/web/app.js has the page module contract)
  "/routes.js": ["routes.js", "text/javascript; charset=utf-8"],
  "/shared.js": ["shared.js", "text/javascript; charset=utf-8"],
  "/pages/status.js": ["pages/status.js", "text/javascript; charset=utf-8"],
  "/pages/tables.js": ["pages/tables.js", "text/javascript; charset=utf-8"],
  "/pages/queries.js": ["pages/queries.js", "text/javascript; charset=utf-8"],
  "/pages/users.js": ["pages/users.js", "text/javascript; charset=utf-8"],
  "/pages/usage.js": ["pages/usage.js", "text/javascript; charset=utf-8"],
  "/pages/syncs.js": ["pages/syncs.js", "text/javascript; charset=utf-8"],
  // the host's views and card (MASON_UI_NAV_LINKS' views, MASON_UI_OVERVIEW_CARD): read, held to their shape, rendered
  "/host-view.js": ["host-view.js", "text/javascript; charset=utf-8"],
  "/pages/host.js": ["pages/host.js", "text/javascript; charset=utf-8"],
  // the charts (src/web/charts.js over uPlot) and what the page vendors whole, pinned, with its licence
  // (src/web/vendor/README.md): served from here, never fetched from elsewhere — a box without internet reads it all
  "/charts.js": ["charts.js", "text/javascript; charset=utf-8"],
  "/vendor/README.md": ["vendor/README.md", "text/plain; charset=utf-8"],
  "/vendor/geist-1.7.2/Geist-Variable.woff2": ["vendor/geist-1.7.2/Geist-Variable.woff2", "font/woff2"],
  "/vendor/geist-1.7.2/GeistMono-Variable.woff2": ["vendor/geist-1.7.2/GeistMono-Variable.woff2", "font/woff2"],
  "/vendor/geist-1.7.2/LICENSE.txt": ["vendor/geist-1.7.2/LICENSE.txt", "text/plain; charset=utf-8"],
  "/vendor/zilla-slab-5.3.0/zilla-slab-latin-700-normal.woff2": ["vendor/zilla-slab-5.3.0/zilla-slab-latin-700-normal.woff2", "font/woff2"],
  "/vendor/zilla-slab-5.3.0/LICENSE.txt": ["vendor/zilla-slab-5.3.0/LICENSE.txt", "text/plain; charset=utf-8"],
  "/vendor/uplot-1.6.32/uPlot.esm.js": ["vendor/uplot-1.6.32/uPlot.esm.js", "text/javascript; charset=utf-8"],
  "/vendor/uplot-1.6.32/uPlot.min.css": ["vendor/uplot-1.6.32/uPlot.min.css", "text/css; charset=utf-8"],
  "/vendor/uplot-1.6.32/LICENSE.txt": ["vendor/uplot-1.6.32/LICENSE.txt", "text/plain; charset=utf-8"],
  // the nav's icons (src/web/shared.js ICONS): Lucide's, one ES module per icon, each its SVG as a string
  "/vendor/lucide-1.56.0/circle-user.mjs": ["vendor/lucide-1.56.0/circle-user.mjs", "text/javascript; charset=utf-8"],
  "/vendor/lucide-1.56.0/chart-column.mjs": ["vendor/lucide-1.56.0/chart-column.mjs", "text/javascript; charset=utf-8"],
  "/vendor/lucide-1.56.0/layout-dashboard.mjs": ["vendor/lucide-1.56.0/layout-dashboard.mjs", "text/javascript; charset=utf-8"],
  "/vendor/lucide-1.56.0/logs.mjs": ["vendor/lucide-1.56.0/logs.mjs", "text/javascript; charset=utf-8"],
  "/vendor/lucide-1.56.0/link.mjs": ["vendor/lucide-1.56.0/link.mjs", "text/javascript; charset=utf-8"],
  "/vendor/lucide-1.56.0/panel-top.mjs": ["vendor/lucide-1.56.0/panel-top.mjs", "text/javascript; charset=utf-8"],
  "/vendor/lucide-1.56.0/menu.mjs": ["vendor/lucide-1.56.0/menu.mjs", "text/javascript; charset=utf-8"],
  "/vendor/lucide-1.56.0/square-terminal.mjs": ["vendor/lucide-1.56.0/square-terminal.mjs", "text/javascript; charset=utf-8"],
  "/vendor/lucide-1.56.0/table.mjs": ["vendor/lucide-1.56.0/table.mjs", "text/javascript; charset=utf-8"],
  "/vendor/lucide-1.56.0/users.mjs": ["vendor/lucide-1.56.0/users.mjs", "text/javascript; charset=utf-8"],
  "/vendor/lucide-1.56.0/x.mjs": ["vendor/lucide-1.56.0/x.mjs", "text/javascript; charset=utf-8"],
  "/vendor/lucide-1.56.0/LICENSE.txt": ["vendor/lucide-1.56.0/LICENSE.txt", "text/plain; charset=utf-8"],
};

/** The page's own scripts, by route (`/app.js`): the only `file` a report of the page's error may name. */
const PAGE_SCRIPTS: ReadonlySet<string> = new Set(Object.keys(PAGE_ROUTES).filter((r) => /\.m?js$/.test(r)));

/**
 * The web page's files, READ ONCE when the server starts (src/web/ beside src/cli/, in a checkout and in the package
 * alike: cli/build.ts copies them): a map of route to bytes. A request's path is looked up in it, never joined onto a
 * folder, so no URL can name another file. A file missing is a broken install, said with the path.
 */
export function pageFiles(dir: string = fileURLToPath(new URL("../web/", import.meta.url))): Map<string, PageFile> {
  return new Map(Object.entries(PAGE_ROUTES).map(([route, [file, type]]) => {
    const at = path.join(dir, file);
    let body: Buffer;
    try { body = fs.readFileSync(at); }
    catch (e) { throw new Error(`the web page's ${file} cannot be read (${at}: ${(e as Error).message}): this Mason is installed incompletely — npm i -g @mason-data/cli again`); }
    return [route, { body, type, immutable: PINNED_VENDOR.test(route) }];
  }));
}

/** How long `/api/queries`' summary is answered from the last read: the Overview asks every 30 s, Usage and Queries
 *  too, and `mason status` at each run — each a 7-day scan of the request log (~0.15 s at 30 M rows). */
export const SUMMARY_TTL_MS = 30_000;

/**
 * ONE READ SHARED FOR `ms`, by time only (`summaryCache`): every ask within `ms` of a read gets that read — the one in
 * flight too, so two pages asking at once cost one scan. A read that fails is not kept: the next ask reads again. So the
 * summary is up to `ms` old (docs/OBSERVABILITY.md says it).
 */
export function timedCache<T>(read: () => Promise<T>, ms: number, clock: () => number = Date.now): () => Promise<T> {
  let kept: { at: number; value: Promise<T> } | null = null;
  return () => {
    const now = clock();
    if (kept !== null && now - kept.at < ms) return kept.value;
    const value = read();
    const mine = { at: now, value };
    kept = mine;
    // a failure is the caller's answer (it awaits `value`); here it only means the read is not kept
    value.catch(() => { if (kept === mine) kept = null; });
    return value;
  };
}

/**
 * `POST /api/share` { secret, role? }: a share opened, its first line of JSON, and THE ANSWER LEFT OPEN: the connection is
 * the share (src/cli/share-run.ts), so a command gone by any means ends it. Only the password's hash arrives here. Past
 * its first line the answer says one thing, why the run ended it.
 */
async function openShare(ctx: RunContext, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (ctx.shares === undefined) {
    sendFailure(res, 409, { message: "this run is on a server, and has an address of its own: mason share is for a run on a laptop", code: "refused", next: [["mason help production", "reaching a server's Postgres API"]] });
    return;
  }
  const shares = ctx.shares;
  const body = JSON.parse(await readBody(req, 64 * 1024)) as { secret?: unknown; role?: unknown; from?: unknown; confirmed?: unknown };
  if (body.from === "page") { await openPageShare(ctx, body, res); return; }
  if (typeof body.secret !== "string" || !/^[0-9a-f]{64}$/.test(body.secret)) throw new Refusal(400, "send { secret, role? }: the password's SHA-256 in hex");
  if (body.role !== undefined && typeof body.role !== "string") throw new Refusal(400, "role is a role's name, or left out");
  let gone = false;
  res.once("close", () => { gone = true; });
  const opened = await shares.open({ secret: body.secret, role: body.role as string | undefined });
  if ("failure" in opened) { sendFailure(res, statusOf(opened.failure), opened.failure, opened.choices ? { choices: opened.choices } : {}); return; }
  const end = (why: string): void => { void shares.close(opened.user, why).catch((e: unknown) => ctx.log(`closing the share ${opened.user} failed: ${(e as Error).message}`)); };
  // the command went while the socket opened
  if (gone) { end("mason share went away"); return; }
  res.once("close", () => end("mason share went away"));
  shares.onEnd(opened.user, (why) => { res.end(`${JSON.stringify({ ended: why })}\n`); });
  res.writeHead(200, { "Content-Type": "application/x-ndjson" });
  res.write(`${JSON.stringify(opened)}\n`);
}

/** The refusal of a page's share where there is none to open (`mason serve`): the command's own words. */
const SERVED_SHARE: Failure = { message: "this run is on a server, and has an address of its own: mason share is for a run on a laptop", code: "refused", next: [["mason help production", "reaching a server's Postgres API"]] };

/**
 * `POST /api/share` { from: "page", confirmed: true, role? }: the web page's Temporary cloud tunnel (src/cli/page-share.ts),
 * answered ONCE with the share and its password, which nothing here keeps; the page's beats hold it from then on.
 * `confirmed` is the person's yes to a public address: on the page, the click on Open a cloud tunnel is that yes, the
 * pane's sentence ("…Opens an address reachable online, protected by a login and password of its own, until you stop
 * it.") what the person has read
 * before it, and no question follows. It is still required of the request: a body without it opens nothing.
 */
async function openPageShare(ctx: RunContext, body: { role?: unknown; confirmed?: unknown }, res: http.ServerResponse): Promise<void> {
  if (ctx.pageShares === undefined) { sendFailure(res, 409, SERVED_SHARE); return; }
  if (body.confirmed !== true) {
    sendFailure(res, 400, { message: "nothing was shared: a temporary public address is opened only once the person said yes to it", code: "usage", fix: "send { from: \"page\", confirmed: true, role? }: the Users page's Temporary cloud tunnel sends it once the person clicks Open a cloud tunnel" });
    return;
  }
  if (body.role !== undefined && typeof body.role !== "string") throw new Refusal(400, "role is a role's name, or left out");
  const r = await ctx.pageShares.open({ role: body.role as string | undefined });
  if ("failure" in r) { sendFailure(res, statusOf(r.failure), r.failure, r.choices ? { choices: r.choices } : {}); return; }
  sendJson(res, 200, r);
}

/**
 * `POST /api/ui/tunnel` { port }: a tunnel to the page (src/cli/security.ts, src/cli/ui-ssh.ts), its ticket in the first
 * line of JSON and THE ANSWER LEFT OPEN, as a share's is: the connection is the tunnel, so its bridge gone by any means
 * takes the Host, the ticket and the cookie with it. A process holding the run's token asks; a page's cookie cannot.
 */
async function openTunnel(ctx: RunContext, tunnels: PageTunnel[], req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.headers.authorization === undefined) { sendFailure(res, 403, { message: "a tunnel is asked for with the run's token: mason ui --ssh does", code: "refused" }); return; }
  if (!ctx.page) { sendFailure(res, 404, { message: "this Mason serves no web page", code: "not_found" }); return; }
  const body = JSON.parse(await readBody(req, 1024)) as { port?: unknown };
  const port = body.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535) throw new Refusal(400, "send { port }: the local port the browser names");
  // its Host would be this server's own, whose cookie is the run's token: rare, and a new local port is one run away
  if (port === ctx.port) { sendFailure(res, 409, { message: `local port ${port} is this server's own port on the server`, code: "refused", fix: "run it again: another local port is chosen" }); return; }
  const tunnel = newTunnel(port);
  tunnels.push(tunnel);
  res.once("close", () => {
    tunnels.splice(tunnels.indexOf(tunnel), 1);
    ctx.log(`web page: the tunnel from local port ${port} closed`);
  });
  ctx.log(`web page: a tunnel opened from local port ${port}`);
  res.writeHead(200, { "Content-Type": "application/x-ndjson" });
  res.write(`${JSON.stringify({ ticket: tunnel.ticket })}\n`);
}

/** How the run's server listens: on 127.0.0.1, and there is no other way (the header says why). */
export function listenOnLoopback(server: http.Server, port: number): Promise<void> {
  return new Promise((resolve) => server.listen(port, "127.0.0.1", resolve));
}

export function createRunServer(ctx: RunContext): http.Server {
  const saidErrors = new Set<string>();
  // the last day's and week's statements, read at most once every SUMMARY_TTL_MS for every page and command that asks
  const summary = timedCache(() => ctx.duck.requests.summary(), SUMMARY_TTL_MS);
  // the tunnels open now (`openTunnel`): the only Hosts the guard takes beside this server's own
  const tunnels: PageTunnel[] = [];
  // the database's checks for logical replication: one at a time for the whole run, never on a timer (the page reads
  // them when a table's Sync choice or the Sync for all tables opens, and /api/pick and /api/sync-all again at save)
  // (and the publications read to name one, issue 1247: the same turn, so the page never holds two reads of the database)
  const turn = oneAtATime((f: () => Promise<unknown>) => f());
  const live: Live = (asked) => turn(() => ctx.liveChecks !== undefined ? ctx.liveChecks(asked) : Promise.resolve({ database: [NO_LIVE_CHECKS], tables: new Map() })) as Promise<LiveVerdict>;
  const onSource: OnSource = (work) => turn(() => ctx.publications === undefined ? Promise.reject(NO_PUBLICATIONS) : ctx.publications.read(work)) as Promise<never>;
  // read once, here: nothing a request names is ever read from disk
  const page = ctx.page ? pageFiles() : new Map<string, PageFile>();
  // the page's icon (MASON_UI_ICON, src/cli/ui-icon.ts), written into its HTML once, here: unset, the same bytes
  const html = page.get("/");
  if (html !== undefined) page.set("/", { ...html, body: pageWithIcon(html.body, ctx.pageIcon ?? null) });
  return http.createServer((req, res) => {
    for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
    const v = guard({ method: req.method ?? "GET", url: req.url ?? "/", host: req.headers.host, origin: req.headers.origin, cookie: req.headers.cookie, authorization: req.headers.authorization }, ctx.port, ctx.token, tunnels);
    if (!v.ok) {
      if (v.status === 303) { res.writeHead(303, { Location: v.location, ...(v.setCookie !== undefined ? { "Set-Cookie": v.setCookie } : {}) }).end(); return; }
      res.writeHead(v.status, { "Content-Type": "text/plain; charset=utf-8" }).end(`${v.reason}\n`);
      return;
    }
    const url = new URL(req.url ?? "/", `http://127.0.0.1:${ctx.port}`);
    // A READ-ONLY PAGE (MASON_UI_READ_ONLY=1): every change the page asks for is refused by rule, before any route is
    // read, so a route added later is refused too — but the exact routes of an area MASON_UI_READ_ONLY_ALLOW names, by
    // the pathname the routes below read; the commands' requests (the run's token) are served as before
    if (ctx.pageReadOnly === true && pageWrite(req.method, req.headers.authorization) && !pageAllows(ctx.pageReadOnlyAllow ?? [], req.method, url.pathname)) {
      sendFailure(res, 403, pageReadOnlyRefusal(ctx.pageReadOnlyAllow ?? []));
      return;
    }
    // HEAD IS GET BY RULE, never route by route: routed as a GET, answered with its status and headers, and its body
    // dropped by Node's own response to a HEAD. It passes nothing GET does not: the guard and the read-only rule above
    // have judged it as the HEAD it is, and only GET routes are reached, none of which changes anything.
    const method = req.method === "HEAD" ? "GET" : req.method;
    void (async () => {
      try {
        const file = method === "GET" ? page.get(url.pathname) : undefined;
        if (file !== undefined) {
          // the page loads: its header's label is read again (MASON_UI_TITLE_FILE), for the state it asks next
          if (url.pathname === "/" && ctx.pageTitle) await ctx.pageTitle.read();
          res.writeHead(200, { "Content-Type": file.type, "Content-Length": file.body.length, ...(file.immutable ? { "Cache-Control": IMMUTABLE } : {}) })
            .end(file.body);
        } else if (method === "GET" && url.pathname === "/api/ping") {
          // what proves a run is up (src/cli/runs.ts answers): this token answered, by this process
          sendJson(res, 200, { pid: process.pid });
        } else if (method === "GET" && url.pathname === "/api/state") {
          // lean, as the page polls it; ?columns=1 with each table's columns (mason status --json)
          // ?fresh=1 (mason add, before it checks its tables): the database as it is now, waited for
          const fresh = url.searchParams.get("fresh") === "1";
          if (fresh && !await readNow(ctx, req, res)) return;
          const columns = url.searchParams.get("columns") === "1";
          // a command's whole state (mason status) reads the header's label again; the page's lean polls never do
          if (columns && ctx.pageTitle) await ctx.pageTitle.read();
          const body = await state(ctx, columns, !fresh) as Record<string, unknown>;
          // ?storage=1 (mason upgrade --check): what the synced data holds of each table, as a start reads it (src/duck/
          // reread.ts). Asked alone, never by the page's poll: it reads the engine's catalog of every synced table
          sendJson(res, 200, url.searchParams.get("storage") === "1" && ctx.duck.storage !== undefined ? { ...body, storage: await ctx.duck.storage() } : body);
        } else if (method === "GET" && /^\/api\/tables\/[^/]+\/columns$/.test(url.pathname)) {
          // one table's columns, read when the page's Columns… form opens (never with the state, polled every 2 s)
          let table: string;
          try { table = decodeURIComponent(url.pathname.split("/")[3]!); }
          catch { throw new Refusal(400, `${url.pathname} does not name a table: GET /api/tables/<schema.table, URL-encoded>/columns`); }
          if (!await readNow(ctx, req, res)) return;
          sendJson(res, 200, tableColumns(ctx, table));
        } else if (method === "GET" && /^\/api\/tables\/[^/]+\/sync$/.test(url.pathname)) {
          // one table's Sync choice, read when the page opens it: each poll's cost, and Live's checks of the database
          let table: string;
          try { table = decodeURIComponent(url.pathname.split("/")[3]!); }
          catch { throw new Refusal(400, `${url.pathname} does not name a table: GET /api/tables/<schema.table, URL-encoded>/sync`); }
          if (!await readNow(ctx, req, res)) return;
          sendJson(res, 200, await tableSyncChoice(ctx, table, live));
        } else if (method === "GET" && url.pathname === "/api/slow") {
          // the last day's slow statements, from the request log (src/duck/requests.ts)
          sendJson(res, 200, { slow: await ctx.duck.requests.slow(SLOW_MS), slowMs: SLOW_MS });
        } else if (method === "GET" && url.pathname === "/api/refused") {
          sendJson(res, 200, await ctx.duck.requests.refused());
        } else if (method === "GET" && url.pathname === "/api/unsupported") {
          // the refused statements grouped by the unsupported SQL they used (src/duck/gaps.ts): mason status
          sendJson(res, 200, await unsupported(ctx, url.searchParams));
        } else if (method === "GET" && url.pathname === "/api/requests") {
          // the filters, read as mason logs --requests reads its options (src/cli/request-filter.ts)
          const q = requestFilter(requestFilterText(url.searchParams));
          if ("message" in q) { sendFailure(res, 400, q); return; }
          sendJson(res, 200, { ...await ctx.duck.requests.page(q), keptDays: ctx.duck.requests.days });
        } else if (method === "GET" && url.pathname === "/api/queries") {
          // the last day's and week's statements in one scan of the request log (mason status); asked on its own, never
          // with /api/state, which the page asks every 2 s
          // (cached SUMMARY_TTL_MS: up to 30 s old)
          sendJson(res, 200, { queries: await summary() });
        } else if (method === "GET" && url.pathname === "/api/activity") {
          // one time range's statements, clients and slowest (the Usage page's), from the request log
          sendJson(res, 200, await activity(ctx, url.searchParams));
        } else if (method === "GET" && url.pathname === "/api/running") {
          sendJson(res, 200, { running: ctx.listener.running() });
        } else if (method === "POST" && url.pathname === "/api/cancel") {
          const body = JSON.parse(await readBody(req, 64 * 1024)) as { session?: unknown; statement?: unknown };
          const whole = (x: unknown): x is number => typeof x === "number" && Number.isInteger(x) && x >= 1;
          if (!whole(body.session)) throw new Refusal(400, "send { session }: the session's number, as mason logs --running lists it");
          if (body.statement !== undefined && !whole(body.statement)) throw new Refusal(400, "statement is the statement's number, as mason logs --running lists it, or left out");
          const r = ctx.listener.cancel(body.session, body.statement);
          if ("cancelled" in r) { sendJson(res, 200, r); return; }
          const running: NextStep = ["mason logs --running", "the statements running now, with their sessions"];
          if ("other" in r) {
            sendFailure(res, 409, { message: `session ${r.other.session} runs another statement now (statement ${r.other.statement}), not statement ${r.asked}: nothing cancelled`, code: "refused",
              why: `statement ${r.asked} ended, and the session began another`, fix: `mason cancel ${r.other.session} --statement ${r.other.statement} stops the one it runs now`, next: [running] });
            return;
          }
          if ("unknown" in r) { sendFailure(res, 404, { message: `no session ${r.unknown} is open`, code: "not_found", why: "it ended, or never was", next: [running] }); return; }
          sendFailure(res, 409, { message: `session ${r.idle} is running no statement: nothing to cancel`, code: "refused", why: "its statement ended, or it is between two", next: [running] });
        } else if (method === "GET" && url.pathname === "/api/logs") {
          // the run's last log entries from memory (mason serve has no file to read): { at, text } each, oldest first
          const lines = Number(url.searchParams.get("lines") ?? Math.min(40, ctx.logs.capacity));
          if (!Number.isInteger(lines) || lines < 1 || lines > ctx.logs.capacity) throw new Refusal(400, `lines is a whole number of log entries, 1 to ${ctx.logs.capacity} (all the run keeps)`);
          const sinceText = url.searchParams.get("since");
          const since = sinceText === null ? undefined : timeParam("since", sinceText, Date.now());
          sendJson(res, 200, { lines: ctx.logs.recent({ lines, ...(since !== undefined ? { since } : {}) }), kept: ctx.logs.capacity });
        } else if (method === "GET" && url.pathname === "/api/events") {
          // the sync's events and the run's restarts, newest last (src/duck/events.ts): mason logs --events, mason status
          sendJson(res, 200, await events(ctx, url.searchParams));
        } else if (method === "GET" && url.pathname === "/api/usage") {
          // usage over time, a sample a minute (src/duck/usage.ts): mason usage
          sendJson(res, 200, await usage(ctx, url.searchParams));
        } else if (method === "POST" && url.pathname === "/api/pick") {
          const body = JSON.parse(await readBody(req, 64 * 1024)) as { table?: unknown; picked?: unknown; columns?: unknown; key?: unknown; sync?: unknown; keep?: unknown; yes?: unknown };
          if (typeof body.table !== "string" || typeof body.picked !== "boolean") throw new Refusal(400, "send { table, picked, columns?, key?, sync?, keep?, yes? }");
          // yes: added even when it likely won't fit on disk (mason add --yes, the page's Add anyway)
          if (body.yes !== undefined && typeof body.yes !== "boolean") throw new Refusal(400, "yes is true or false");
          // a sync by the one grammar mason add --sync reads too (src/lib/table-sync.ts parseAskedSync): default, or a sync: value
          const sync = body.sync === undefined ? undefined : parseAskedSync(body.sync);
          if (sync !== undefined && "problem" in sync) throw new Refusal(400, `sync ${JSON.stringify(body.sync)}: ${sync.problem}`);
          if (body.columns !== undefined && !(Array.isArray(body.columns) && body.columns.every((c) => typeof c === "string"))) throw new Refusal(400, "columns is a list of column names, or [\"*\"]");
          if (body.key !== undefined && !(Array.isArray(body.key) && body.key.length > 0 && body.key.every((c) => typeof c === "string"))) throw new Refusal(400, "key is a list of column names");
          // an edit is checked against the database's tables as they are now (a table made since the last read included)
          if (!await readNow(ctx, req, res)) return;
          if (body.picked) {
            // the file as it was (its text, read once with the edit): an edit that sets a table to sync: replication the
            // database cannot serve is undone below
            const at = sourceOnDisk(ctx);
            // a switch to replication: the database's checks read again now, before anything is written — asked as its
            // own sync, or as the file's (`default`) where the file's is replication (issue 1217)
            const intoReplication = sync?.mode === "replication" || (sync?.mode === "default" && effectiveSync(at.parsed, undefined).sync.mode === "replication");
            const liveRefused = sync !== undefined && intoReplication ? await liveRefusal(ctx, at, body.table, (body.columns as string[] | undefined) ?? ["*"], (body.key as string[] | undefined) ?? null,
              { sync, keep: body.keep === true }, live) : null;
            if (liveRefused !== null) { sendFailure(res, statusOf(liveRefused), liveRefused); return; }
            // the catalog the add is checked against: the shape of the table it wrote is what the add confirms
            const seen = ctx.facts().tables;
            const r = pick(ctx, body.table, (body.columns as string[] | undefined) ?? ["*"], (body.key as string[] | undefined) ?? null, { ...(sync !== undefined ? { sync } : {}), keep: body.keep === true, yes: body.yes === true }, at);
            // A LIVE SWITCH INTO REPLICATION is held to the start's checks (wal_level, the role, a free slot): one the
            // database cannot serve would leave the table, polled until now, NOT kept current for ever — the file is put
            // back as it was, byte for byte, and the refusal says what the database lacks and the line that polls it
            const now = r.already || ctx.checkReplication === undefined ? null : parseSourceText(fs.readFileSync(at.file, "utf8"), at.parsed.name, at.file);
            const refused = now === null || "problems" in now ? null : await ctx.checkReplication!(now);
            if (refused !== null) { fs.writeFileSync(at.file, at.text); sendFailure(res, statusOf(refused), refused); return; }
            if (!r.already) ctx.log(`added ${r.table} to ${r.file}`);
            // added anyway though it likely won't fit: said on its state until its first sync is in; synced again whole
            // with room, no longer said
            if (r.disk !== null && "fits" in r.disk && !r.disk.fits) anywayOf(ctx).set(r.table, shortageOf(r.disk));
            else if (r.disk !== null) anywayOf(ctx).delete(r.table);
            // a sync alone asked of a table added (--sync): its columns are not the person's choice now, so what arrived
            // meanwhile is left out as the run leaves it out (src/cli/dev.ts leaveOut)
            ctx.sourcesChanged(body.keep === true ? [] : [r.table], body.keep === true ? [] : [{ table: r.table, shape: seen.find((t) => t.source === r.table)?.shape }]);
            sendJson(res, 200, { ...r, state: await state(ctx, false, false) });
          } else {
            const r = removeTables(ctx, [body.table]);
            for (const t of r.removed) { ctx.log(`removed ${t} from ${r.file}`); anywayOf(ctx).delete(t); }
            ctx.sourcesChanged(r.removed);
            sendJson(res, 200, { ...r, state: await state(ctx, false, false) });
          }
        } else if ((method === "GET" || method === "POST") && url.pathname === "/api/sync-all") {
          // THE SYNC FOR ALL TABLES (issue 1218; src/cli/source-edit.ts planSyncForAll, setSyncForAll): GET says what
          // setting it would do to each table, before the page saves it; POST writes it, through the one writer. A GET that
          // names no sync answers the choices: the sync for all tables now, the tables with their own, the polls offered,
          // and Live with the database's own checks (issue 1219: a refused one greys it out, with its reason and fix)
          if (method === "GET" && !url.searchParams.has("sync")) {
            const at = sourceOnDisk(ctx);
            const top = effectiveSync(at.parsed, undefined);
            const verdict = await live(liveAsks(ctx, at.parsed));
            const database = verdict.database;
            // where a publication is what refuses Live, for any table: the offer to name one, or why not here (issue 1247)
            const name = nameOffer([...database, ...[...verdict.tables.values()].flat()], at.parsed, ctx.root);
            sendJson(res, 200, { now: { value: syncText(top.sync), from: top.from === "file" ? "file" : "default" }, own: at.parsed.tables.filter((e) => e.sync !== null).map((e) => e.table),
              polls: POLL_PRESETS.map((p) => `poll ${p}`), live: { allowed: database.every((c) => c.state !== "refused"), checks: database, ...(name !== null ? { name } : {}) }, file: at.file });
            return;
          }
          const asked = method === "GET" ? { sync: url.searchParams.get("sync") ?? undefined, switchOwn: url.searchParams.get("switchOwn") === "1", big: url.searchParams.getAll("big") }
            : JSON.parse(await readBody(req, 64 * 1024)) as { sync?: unknown; switchOwn?: unknown; big?: unknown };
          const sync = asked.sync === undefined ? undefined : parseSync(asked.sync);
          if (sync === undefined || "problem" in sync) throw new Refusal(400, `send { sync, switchOwn?, big? }: sync ${sync === undefined ? "is missing" : `${JSON.stringify(asked.sync)}: ${sync.problem}`}`);
          if (asked.switchOwn !== undefined && typeof asked.switchOwn !== "boolean") throw new Refusal(400, "switchOwn is true or false");
          if (asked.big !== undefined && !(Array.isArray(asked.big) && asked.big.every((t) => typeof t === "string"))) throw new Refusal(400, "big is a list of tables (schema.table)");
          const o = { sync, switchOwn: asked.switchOwn === true, big: (asked.big as string[] | undefined) ?? [] };
          // checked against the database's tables as they are now
          if (!await readNow(ctx, req, res)) return;
          const at = sourceOnDisk(ctx);
          // LIVE FOR ALL TABLES (issue 1219): every added table's checks read in one pass, before saving and again at the save
          const checked = sync.mode === "replication" ? { ...o, live: liveForAll(await live(liveAsks(ctx, at.parsed)), ctx.facts().tables) } : o;
          if (method === "GET") { sendJson(res, 200, { ...planSyncForAll(at.parsed, catalogOf(ctx), checked).plan, file: at.file }); return; }
          const r = setSyncForAll(at, catalogOf(ctx), checked);
          // a file that still replicates a table is held to the start's checks, as an add is, and put back on a refusal
          const now = r.already || ctx.checkReplication === undefined ? null : parseSourceText(fs.readFileSync(at.file, "utf8"), at.parsed.name, at.file);
          const refused = now === null || "problems" in now ? null : await ctx.checkReplication!(now);
          if (refused !== null) { fs.writeFileSync(at.file, at.text); sendFailure(res, statusOf(refused), refused); return; }
          if (!r.already) ctx.log(`set the sync for all tables to ${r.sync} in ${r.file}${r.changed ? `: ${r.changed} ${r.changed === 1 ? "table's" : "tables'"} sync changed` : ""}`);
          // only syncs changed: no table's columns are the person's choice now (as a sync alone asked of one table)
          ctx.sourcesChanged([]);
          sendJson(res, 200, { ...r, state: await state(ctx, false, false) });
        } else if ((method === "GET" || method === "POST") && url.pathname === "/api/publication") {
          // NAMING THE PUBLICATION (issue 1247; src/cli/publication-name.ts, the page's and mason publication's one
          // implementation): GET with no name, the database's publications and the CREATE statement for one; GET with a
          // name, that one checked against the added tables and what reading it costs; POST, the name written through the
          // one writer of the sources file, the run told, and the name checked again
          await publicationRoute(ctx, method, url, req, res, onSource);
        } else if (method === "POST" && url.pathname === "/api/ui/error") {
          // the web page's own error: where it happened, never its words (src/cli/ui-errors.ts); every field checked
          if (ctx.uiErrors === undefined) { sendFailure(res, 404, { message: "this run records no errors of the web page", code: "not_found" }); return; }
          const body = JSON.parse(await readBody(req, UI_ERROR_BODY_MAX, (m) => new Refusal(413, `a report of the web page's error is at most ${UI_ERROR_BODY_MAX} bytes: ${m}`))) as unknown;
          const r = uiErrorReport(body, PAGE_VIEWS, PAGE_SCRIPTS);
          if ("code" in r) { sendFailure(res, 400, r); return; }
          if (!ctx.uiErrors.take(r)) {
            sendFailure(res, 429, { message: "the web page reported too many errors this minute: this one is counted, not recorded", code: "refused",
              fix: "the events have the first of them: mason logs --events --failed" });
            return;
          }
          sendJson(res, 200, { recorded: true });
        } else if (method === "POST" && url.pathname === "/api/ui/tunnel") {
          await openTunnel(ctx, tunnels, req, res);
        } else if (method === "POST" && url.pathname === "/api/share") {
          await openShare(ctx, req, res);
        } else if (method === "GET" && url.pathname === "/api/share/choices") {
          // what a share with no role named reads, or the roles to choose from: the page asks before it asks the person
          if (ctx.pageShares === undefined) { sendFailure(res, 409, SERVED_SHARE); return; }
          const r = await ctx.pageShares.choices();
          if ("failure" in r && r.choices === undefined) { sendFailure(res, statusOf(r.failure), r.failure); return; }
          sendJson(res, 200, "failure" in r ? { choices: r.choices } : { choices: [], role: r.role, reads: r.reads });
        } else if ((method === "POST" && /^\/api\/share\/[^/]+\/beat$/.test(url.pathname)) || (method === "DELETE" && /^\/api\/share\/[^/]+$/.test(url.pathname))) {
          // the page's share: a beat holds it, a DELETE is Stop; a share of mason share's is its command's to end
          if (ctx.pageShares === undefined || ctx.shares === undefined) { sendFailure(res, 409, SERVED_SHARE); return; }
          let user: string;
          try { user = decodeURIComponent(url.pathname.split("/")[3]!); }
          catch { throw new Refusal(400, `${url.pathname} does not name a share`); }
          const from = ctx.shares.fromOf(user);
          if (from === "command") { sendFailure(res, 409, { message: `the share ${user} is mason share's: Ctrl-C in its terminal ends it`, code: "refused" }); return; }
          const ended = ctx.shares.ended;
          const why = ended?.user === user ? `: ${ended.why}` : "";
          const ok = method === "DELETE" ? await ctx.pageShares.stop(user) : ctx.pageShares.beat(user);
          if (!ok) { sendFailure(res, 404, { message: `the share ${user} is not open${why === "" ? "" : `; it ended${why}`}`, code: "not_found", fix: "Open a cloud tunnel, in the Users page's Temporary cloud tunnel, opens a new one, with a new address and password" }); return; }
          sendJson(res, 200, { ok: true });
        } else if (method === "POST" && /^\/api\/share\/[^/]+$/.test(url.pathname)) {
          // what the command knows of its tunnel, as it knows it: mason status says it, and the run stops the client
          const body = tunnelReport(JSON.parse(await readBody(req, 64 * 1024)));
          if (body === null) throw new Refusal(400, "send { via?, host?, port?, endsAt?, state?, pid? }: what the command knows of its tunnel");
          const user = decodeURIComponent(url.pathname.slice("/api/share/".length));
          if (ctx.shares?.update(user, body) !== true) { sendFailure(res, 404, { message: `no share ${user} is open`, code: "not_found" }); return; }
          sendJson(res, 200, { ok: true });
        } else if (method === "GET" && url.pathname === "/api/users") {
          // mason user list --json's shape: the users, and whether each connects (and with ?lastUsed=1 when each was last used)
          const r = listUsers(ctx.users.file, ctx.users.apiKey, clientLink(ctx.users), ctx.roles?.() ?? NO_ROLES);
          if ("message" in r) { sendFailure(res, statusOf(r), r); return; }
          // the last use is a scan of the request log (~0.15 s on a week of 50 statements a second): only when asked
          // (?lastUsed=1: mason user list, the Users page every 30 s), never for the Overview's poll, which does not show it
          const used = url.searchParams.get("lastUsed") === "1" ? await withLastUsed(r.users, ctx.duck.requests, ctx.log)
            : { users: r.users, lastUsedNote: LAST_USED_NOT_ASKED, requestLogDays: ctx.duck.requests.days };
          sendJson(res, 200, { ...used, urlNote: null, next: nextJson([["mason user add <name>", "a user for a tool: its password and URL, printed once"]]) });
        } else if (method === "POST" && url.pathname === "/api/users") {
          const body = JSON.parse(await readBody(req, 64 * 1024)) as { name?: unknown; role?: unknown; set?: unknown; from?: unknown };
          if (typeof body.name !== "string") throw new Refusal(400, "send { name }: the user's name");
          if (body.role !== undefined && typeof body.role !== "string") throw new Refusal(400, "send { name, role }: the role's name, a string");
          if (body.set !== undefined && !(Array.isArray(body.set) && body.set.every((x) => typeof x === "string"))) throw new Refusal(400, "send { name, role, set }: set is a list of \"attribute=value\" strings, as mason user add --set takes them");
          if (body.from !== undefined && !(Array.isArray(body.from) && body.from.every((x) => typeof x === "string"))) throw new Refusal(400, "send { name, from }: from is a list of address ranges (\"10.0.0.0/16\"), as mason user add --from takes them");
          // the role must be one the roles file names NOW (src/cli/user.ts roleToAdd): refused before anything is written
          const roleProblem = body.role === undefined ? null : roleToAdd(body.role, ctx.roles?.() ?? NO_ROLES);
          if (roleProblem !== null) { sendFailure(res, statusOf(roleProblem), roleProblem); return; }
          // its attributes, held to the role as mason user add holds them (src/cli/user.ts attributesToAdd): one grammar
          const rolesNow = ctx.roles?.() ?? NO_ROLES;
          const attributes = attributesToAdd(body.name, typeof body.role === "string" ? body.role : userRole({}, rolesNow).role, (body.set as string[] | undefined) ?? [], rolesNow);
          if ("refused" in attributes) { sendFailure(res, statusOf(attributes.refused), attributes.refused); return; }
          // mason user add --json's shape: its password, once, and the URL to paste (this run is up, so it has one)
          const r = addUser(ctx.users.file, ctx.users.apiKey, body.name, { link: clientLink(ctx.users), database: ctx.users.database, roles: ctx.roles?.() ?? NO_ROLES,
            ...(typeof body.role === "string" ? { role: body.role } : {}), attributes: attributes.values, ...(Array.isArray(body.from) ? { from: body.from as string[] } : {}) });
          if ("message" in r) { sendFailure(res, statusOf(r), r); return; }
          const { replaced, ...added } = r;
          ctx.log(`user ${added.user} added${replaced ? " (in place of one the API key's rotation had removed)" : ""}`);
          sendJson(res, 200, { ...added, next: nextJson(addedNext(added.user, true)) });
        } else if (method === "POST" && /^\/api\/users\/[^/]+\/from$/.test(url.pathname)) {
          // mason user from --json's shape, through its own function: the user's address ranges replaced (null: any address)
          let name: string;
          try { name = decodeURIComponent(url.pathname.split("/")[3]!); }
          catch { throw new Refusal(400, `${url.pathname} does not name a user: POST /api/users/<name>/from`); }
          const body = JSON.parse(await readBody(req, 64 * 1024)) as { from?: unknown };
          if (!(body.from === null || (Array.isArray(body.from) && body.from.every((x) => typeof x === "string")))) throw new Refusal(400, "send { from }: a list of address ranges (\"10.0.0.0/16\"), or null for any address");
          const r = setUserFrom(ctx.users.file, name, body.from as string[] | null);
          if ("message" in r) { sendFailure(res, statusOf(r), r); return; }
          if (!r.already) ctx.log(`user ${r.changed.name} connects from ${rangesText(r.changed.from)}`);
          sendJson(res, 200, { ...r, next: nextJson(fromNext(r.changed.name, r.changed.from)) });
        } else if (method === "POST" && /^\/api\/users\/[^/]+\/(disable|enable)$/.test(url.pathname)) {
          // mason user disable|enable --json's shape, through its own functions: kept, its password unchanged
          const [, , , encoded, verb] = url.pathname.split("/") as [string, string, string, string, "disable" | "enable"];
          let name: string;
          try { name = decodeURIComponent(encoded); }
          catch { throw new Refusal(400, `${url.pathname} does not name a user: POST /api/users/<name>/${verb}`); }
          if (verb === "disable") {
            const r = disableUser(ctx.users.file, name);
            if ("message" in r) { sendFailure(res, statusOf(r), r); return; }
            if (!r.already) ctx.log(`user ${r.disabled.name} disabled`);
            sendJson(res, 200, { ...r, next: nextJson(disabledNext(r.disabled.name)) });
          } else {
            const r = enableUser(ctx.users.file, name);
            if ("message" in r) { sendFailure(res, statusOf(r), r); return; }
            if (!r.already) ctx.log(`user ${r.enabled.name} enabled`);
            sendJson(res, 200, { ...r, next: nextJson(enabledNext(r.enabled.name)) });
          }
        } else if (method === "DELETE" && /^\/api\/users\/[^/]+$/.test(url.pathname)) {
          // one segment, the user's name encoded (a name holds no `/`): the route MASON_UI_READ_ONLY_ALLOW=users names
          let name: string;
          try { name = decodeURIComponent(url.pathname.slice("/api/users/".length)); }
          catch { throw new Refusal(400, `${url.pathname} does not name a user: DELETE /api/users/<name>`); }
          const r = removeUser(ctx.users.file, name);
          if ("message" in r) { sendFailure(res, statusOf(r), r); return; }
          ctx.log(`user ${r.removed.name} removed`);
          sendJson(res, 200, { ...r, next: nextJson(REMOVED_NEXT) });
        } else if (method === "POST" && url.pathname === "/api/sync") {
          // A SYNC IS ANSWERED AS SOON AS IT HAS STARTED (issue 1007): it scans each table whole on the database, minutes
          // for a big one, longer than a proxy in front of mason serve keeps a request open. `202 { sync }`, then
          // `/api/state` `tables[].syncByHand` follows it to its end. `wait: true` (mason sync, on loopback) holds the
          // request to the end and answers what the sync did, as before. A refusal is answered at once either way.
          const body = JSON.parse(await readBody(req, 64 * 1024)) as { tables?: unknown; wait?: unknown };
          if (!Array.isArray(body.tables) || !body.tables.length || !body.tables.every((x) => typeof x === "string") || (body.wait !== undefined && typeof body.wait !== "boolean")) {
            throw new Refusal(400, "send { tables: [schema.table, …], wait?: true }");
          }
          const tables = [...new Set(body.tables as string[])];
          const syncs = syncsOf(ctx);
          // A SYNC BY HAND OF ONE OF THEM RUNNING, or waiting for the pass ahead of it: refused `busy` at once (the owner, on
          // issue 1007: a second Sync now is never queued for another read of the table), with that sync beside it
          const running = syncs.running(tables);
          if (running !== null) { sendFailure(res, 409, busyFailure(tables, running), { code: "busy", sync: running }); return; }
          // A TABLE HELD BY ITS ENTRY (issue 1074) is looked at again first: `mason sync` of a `sync: off` table is how it is
          // read again, so a hold the database fixed since (a rename put back) is let go and the sync runs, as main's did
          if (ctx.duck.lookAtHeld !== undefined) await ctx.duck.lookAtHeld(tables);
          // the sync's one check, as it is asked: a refusal now is the answer (`busy` while the run itself syncs it), and no sync starts
          const refused = ctx.duck.refused(tables);
          if (refused !== null) { sendFailure(res, refused.code === "not_found" ? 404 : 409, { message: refused.message, code: refused.code, ...(refused.code === "busy" ? { fix: BUSY_FIX } : {}) }, { code: refused.code, ...(refused.follow !== null ? { follow: refused.follow } : {}) }); return; }
          const started = syncs.start(tables, () => ctx.duck.poll(tables), (e) => {
            if (e instanceof PollRefused) return { code: e.code, message: e.message, ...(e.follow !== null ? { follow: e.follow } : {}) };
            const why = ((e as Error).message.split("\n---\n").pop() ?? String(e)).split("\n")[0]!;
            ctx.log(`sync by hand of ${tables.join(", ")} failed: ${why}`);
            return { code: "failed", message: (e as Error).message };
          });
          if (body.wait !== true) { sendJson(res, 202, { sync: started.sync }); return; }
          const done = await started.done;
          if (done.answer !== undefined) { sendJson(res, 200, done.answer); return; }
          const f = done.failure!;
          if (f.code === "failed") sendFailure(res, 500, { message: f.message, code: "failed", next: [["mason logs", "the run's log: what it was doing"]] });
          else sendFailure(res, f.code === "not_found" ? 404 : 409, { message: f.message, code: f.code, ...(f.code === "busy" ? { fix: BUSY_FIX } : {}) }, { code: f.code, ...(f.follow !== undefined ? { follow: f.follow } : {}) });
        } else if (method === "POST" && url.pathname === "/api/remove") {
          const body = JSON.parse(await readBody(req, 64 * 1024)) as { tables?: unknown };
          if (!Array.isArray(body.tables) || !body.tables.length || !body.tables.every((m) => typeof m === "string")) throw new Refusal(400, "send { tables: [name, …] }");
          if (!await readNow(ctx, req, res)) return;
          const r = removeTables(ctx, body.tables as string[]);
          // the sync stops copying a removed table, and drops its copy
          ctx.sourcesChanged(r.removed);
          for (const t of r.removed) ctx.log(`removed ${t} from ${r.file}`);
          sendJson(res, 200, { ...r, state: await state(ctx, false, false) });
        } else {
          sendFailure(res, 404, { message: `no ${req.method} ${url.pathname}: this is mason start's server for the mason command (mason --help)`, code: "not_found" });
        }
      } catch (e) {
        if (e instanceof Refusal) { sendFailure(res, e.status, e.failure, e.extra); return; }
        if (e instanceof SyntaxError) { sendFailure(res, 400, { message: `the body is not JSON: ${e.message}`, code: "usage" }); return; }
        // said ONCE per distinct reason: a command may ask every second, and a stack a second buried the terminal
        const why = ((e as Error).message.split("\n---\n").pop() ?? String(e)).split("\n")[0]!;
        const key = `${url.pathname} ${why}`;
        if (!saidErrors.has(key)) { saidErrors.add(key); ctx.log(`command server: ${req.method} ${url.pathname} failed: ${why}`); }
        sendFailure(res, 500, { message: (e as Error).message, code: "failed", next: [["mason logs", "the run's log: what it was doing"]] });
      }
    })();
  });
}
