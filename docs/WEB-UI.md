# The web page (`mason ui`)

`mason start` and `mason serve` serve a web page beside the commands, in a browser tab: a left sidebar of pages (Overview, Tables,
Users, and the Observability group's three views: Queries, Usage and Sync events) over the state `mason status`, `mason tables`,
`mason user`, `mason usage` and `mason logs` read.

```bash
mason ui              # opens the page in your browser
mason ui --no-open    # prints its URL only
mason ui --json       # { url, port, next }

mason ui --ssh deploy@mason.example.com    # a server's page, from your machine ("On a server", below)
mason ui --replica acme/shop               # a hosted replica's page, for its organisation's owner (docs/HOSTED-API.md)
```

## What it shows

The page has a sidebar on the left — the project (the database, a **demo** badge when it is the demo database), a nav of
**Overview · Tables · Users** and, under the **Observability** heading, **Queries · Usage · Sync events**, each a link with its
icon, the one shown a filled row; at its foot how long ago Mason last answered and the version — and shows one view at a
time beside it, chosen by
the address's hash, so a view can be bookmarked and Back goes to the one before:

| Hash | View |
|---|---|
| `#overview` (none, or one it does not know) | the Overview |
| `#tables`, `#tables?show=failed` | Tables (only the tables whose sync failed) |
| `#users`, `#users?show=removed` | Users (its Active tab; the Removed tab) |
| `#observability/queries` (`#observability`) | Observability › Queries; `?slow=1`, `?status=` (`completed`, `refused`, `failed`, `refused-or-failed`, `cancelled`), `?user=`, `?client=` set those filters |
| `#observability/usage` | Observability › Usage |
| `#observability/syncs` | Observability › Sync events; `?failures=1` ticks Failures only, `?table=` chooses the table |

The hashes of before still land on their view: `#status` is the Overview, `#queries` and `#usage` their views, `#logs`
and `#observability/logs` Sync events. In each Observability view's header row, right of its title, is **the time range the three share**: a segmented control — **Last 15 mins** · Last hour · 24 hours · 7 days · 30 days · 90 days, the last 15 minutes unless the hash says (`?range=1h`, `?range=7d`, `?range=90d`); 30 and 90 days only where Mason keeps that much history (`MASON_HISTORY_DAYS`, 7 by default), else shown disabled with that setting as the reason
— kept in the hash, so a link carries it (the sidebar's links to the three keep it too). **Every range is live**, said **Live**
left of the control (the same word at every range, so the control never moves when the range changes). Each is read
again by itself: the last 15 minutes and the hour every few seconds, 24 hours every 30 seconds, and a week or more
every minute, since those reads scan more of the logs. Live's title says how often. Queries reads the request log since then,
Usage the range's statements, clients and samples (a minute a point for the last 15 minutes and the hour, an hour for the day, six hours
for the week, a day for 30 and 90 days), Sync events the sync's events since then; each
view's own filters compose with it. Only the view shown asks Mason anything, each read at the rate its data changes,
and nothing while the tab is hidden. How long ago Mason last answered is at the sidebar's foot.

Below 1000 px the sidebar is a rail of icons, each label its icon's tooltip (on hover and on focus) and still the link's
name to a screen reader; below 640 px it is a top bar — a menu button, Mason, the project — whose button opens the nav as
a sheet over the page: the focus goes to its first link, and Escape, a click outside it, the focus leaving it or a link
followed close it. The icons are Lucide's (ISC), vendored whole under `src/web/vendor/lucide-1.56.0/`, drawn inline at
16 px in the text's colour.

- **Overview** (`#overview`, read only): under the title **mason status**, the run's word (Ready, Under way or Failed)
  beside a big dot, and one line saying what it means for the synced data, from `/api/state` alone (`readiness`,
  `totals`, the tables' `sync.state`): Ready, "Every added table is synced and served" (the sentence `mason status`
  ends on, `READY_TEXT`); Under way, "2 of 3 tables synced, the rest syncing" (or, every one synced, how many are
  being caught up by their one poll); Failed, "1 table's sync failed: see Tables", Tables the failed ones. Under the line,
  `mason status`'s **Source** row: the Postgres Mason syncs from, and whether it is your main database or a read
  replica. Then cards
  for the tables synced, the rows, the last sync, the synced data's file, the last day's statements with their p95,
  and the last day's **Errors** (every failed event: failed syncs, restarts and the web page's own errors,
  `/api/events?failed=1&since=24h`, read up to 1,000: at that, "1,000+") and **Query errors** (the big number the
  queries that failed, the refused ones on the line under it, `/api/queries`' `day`). Each card has a
  24-hour sparkline once there are two hours to draw, and **each is a link** into the view that lists what it counts:
  the tables (the failed ones when a first sync failed), Usage for the synced data's file, Queries for the statements,
  the slow ones for the p95, the refused or failed ones for the query errors, and Sync events' failures over the last
  24 hours for the errors. A count the page could not read is "unknown" with its reason, never 0. Eight cards:
  four by two from 641 px up, two a row on a phone. The host's card (`MASON_UI_OVERVIEW_CARD`) is not among them. It is
  drawn first, above everything, at the full width ("Host views").
- **Overview**, Getting started (while setting up is not done): ✓ Mason is running · ✓/○ Sync a table · ✓/○ Create
  a user — each step in the same words done or not (the ✓ or ○ says which), each ○ with its one action (**Add a table**
  → Tables, **Add a user** → Users). It is done while at least one added table is synced and at least one user exists
  (not removed), read from `/api/state` alone (`tables[].copy`, `users.active`); whether a tool has queried Mason does
  not count, so a deployment nobody queried for a week stays done. With every table or every user removed, it is shown
  again. **While it is shown, the word's box and it are the whole Overview**: the cards and the rest appear once both
  are done and it goes. The word's box is always shown once a table is added, so the state of the synced data is never hidden while you set
  up. Not drawn while it cannot tell (`users` unreadable, `{ error }`, or a run that does not say it). On a read-only
  page that adds no user the step shows without its button. How to connect is not on the Overview: it is on Queries'
  empty log, and the Users page.
- **Overview**, the tables not synced yet: a bar each with the line `mason wait` prints (a first sync not begun shimmers,
  with no % beside it), and nothing once every table is synced.
- **Overview**, the facts: one table, **Mason**, in the page's own words: **Source** (the database's name and host, its
  Postgres version, and whether it is your main database or a read replica), the warnings, Mason (its version and how
  long it has been up), the restarts when there were any, and the disk (free, and what the synced data uses). Who is
  connected is on the Usage page. Under it, as quiet lines: that the database is on another machine, and how text
  sorts where it differs from the database. In replication mode, a Changes table shows the stream and the WAL its slot holds.
- **Overview**, the unsupported SQL: when a statement used SQL Mason does not support in the last day, one line naming
  the most refused entry of `docs/SQL-SUPPORT.md`, with **See all** (Queries).
- **Tables** (`#tables`): the database's tables, as `mason tables` lists them, in two lists, **Added** over **Not
  added**, each with its count and in the order `mason tables` lists them, with a search box over both and **Failed
  only** (the failed tables alone; `#tables?show=failed` ticks it). A table added or removed while the page is shown
  keeps its row in its list, its state changing in place, and moves to the other list only when the lists are laid out
  again: the page shown again, or the search box's text or Failed only changed (a click moves no other row). With hundreds of tables the first 100 that pass are
  written, then **Show 100 more** and **Show all**; the search is over every table, at once. A long name is never cut: it wraps in its cell.
- **Tables**, an added table: its state (Synced, Syncing, Failed or Waiting) over its bar — every added table has
  one, as `mason status` draws one for each: full at 100% once synced, red when its first sync failed, amber when it is not kept
  current, moving while it syncs, a shimmer while it waits — its rows, its key, its columns and its sync (each a
  button, below), its last sync over how long it took, and the table's size. What is said at length (the words `mason wait` prints after a bar not yet full, an error, why a table
  cannot be added, its stream state) is its note, a line of its own under the row, across every column — written for
  every row, empty when it says nothing, so a note that comes or goes moves no row. **View events** opens Sync events narrowed
  to that table; **Sync now** runs `mason sync` for it
  (its button says Syncing…, then Synced ✓, in one width; the run answers as the sync starts and the page follows it in
  `/api/state` `tables[].syncByHand`, so a reload mid-sync still says Syncing…), and is shown disabled, with the reason as its title, while
  `mason sync` of the table would be refused: its first sync not finished or failed, being read again whole, being
  caught up (`/api/state` `tables[].syncRefusal`, the sync's own check); **Remove** asks first, then runs `mason remove`.
  **Nothing a click does moves another row or a column**: the columns are fixed widths, a question (Remove's), a form
  (Columns…) and what an action answered are popovers beside the button, over the rows and never between them — an
  answer, like a refusal, stays until it is dismissed (its Dismiss, Escape, or the next action's answer or question in
  its place) — and only an expander the reader opens (a request's details, a first sync's whole error) pushes the rows
  under it down. **What Add or Sync now answered covers no other control** (issue 884): the answer is placed under its
  row's actions, over them or on their left, wherever it covers no button, link or box of any row; where every place
  covers one (a phone's rows, or a long answer beside a narrow list), it is a bar fixed at the window's bottom, beside
  the sidebar, with its Dismiss, still read out (`role="status"`), the page's end given its height so every row can be
  scrolled clear of it. A tap on the answer is always the answer's, never a control's under or near it, with a finger
  too: the answer is itself a target a browser keeps a tap on, and docked, an unseen band of 16 px above it is its own.
  Docked, its Dismiss stays in view at its bottom however long the answer, the rest scrolling above it; what the
  person scrolled in it stays put when the page is written again; and a long table name in its facts wraps rather
  than squeezing the value beside it (`placePops`, src/web/shared.js).
- **Tables**, **the name keeps its room at every width** (issue 884: it was 2 px at 1024 px): measured against the
  list's card, the name gets at least 200 px, and the less important columns give way first. In Added: Key below about
  1590 px, then Size (1490), Last sync (1370), Rows (1270), Columns (1150) and Sync (1040) beside the full sidebar.
  Columns and Sync give way last because they are buttons, and a button is easier to find in a column than in a note.
  Not added has no Columns or Sync column, so its other columns have more room: Key gives way below about 1350 px,
  then Size (1250), Last sync (1130) and Rows (1030). A column
  given way says its fact in the row's note instead ("key id", "size 1.2 MiB", "last sync 3 h ago, took 0.2 s", "1,200
  rows"). For Columns and Sync, the note shows the button itself ("All columns", "Sync: Off"), so it can be pressed at
  every width, a phone's too. **A table's name and
  its state are never cut with "…"** (the owner: "otherwise we can't see them"): each wraps in its cell — a name after
  its `.` and `_` where it can, anywhere where it must — and the row grows to fit. On a phone the same columns give way,
  the state is narrower and a row's actions are stacked in a column of their own, so the list fits its card and every
  name and state reads whole. The page never scrolls sideways.
- **Tables**, an added table's **columns**, in its Columns column: which it syncs in a few words — "All columns",
  "5 of 12 columns" or "All but 1 column", the columns themselves its tooltip (`/api/state` `tables[].entry`,
  `addedColumns`, `columnCount`). It is a button that opens the table's **column form**, a dialog beside it that reads
  `GET /api/tables/<table>/columns` once, as it opens. It has two choices: **All columns, and any added to the table
  later**, chosen for every column (`{}`, or the `exclude:` of secret-looking columns `mason add` writes:
  `everyColumnLeavesOut`, which All names); with columns left out, All starts with the row's own words ("All but 7
  columns. Left out because they look like secrets: …"), its count from the same helper as the row's (`leftOut`,
  issue 960); and **Only these columns**, chosen for a `columns:` list, with its boxes
  under it ticked as the list says. The boxes are hidden while All is chosen (by the radio, in app.css), and are every
  column but what All leaves out, so choosing Only these starts from what is synced. Only these with no box ticked is
  refused on the page, since an empty list would be sent as every column. For a table with no primary key, it also
  ticks its `key:`. Before Save it says what saving costs: the table is synced again in full from
  the database, which takes a while and adds load on a big table, and its synced data can still be queried until the
  new sync finishes; saving the same columns changes nothing and starts no sync. Save sends `POST /api/pick`
  `{ table, picked: true, columns?, key? }`, as `mason add <table> --columns …` does, its sync kept; boxes that say what
  the entry says send the entry's own lists, so the run answers `already` and writes nothing. **An entry the boxes cannot
  show** — an `exclude:` written by hand, or every column with a secret-looking one kept on purpose — is described at
  the top of the form, its boxes the columns synced now, and the form says that saving replaces the entry with the
  columns ticked. Where the page may not edit the sources file, the columns are said alone, with no button. The Not
  added list has no Columns or Sync column, since a table not added has neither. Its own Columns… is beside its Add
  (below). A table added from that list keeps its row there until the lists are laid out again, and its columns and
  its sync are buttons in the line under it.
- **Tables**, the **Sync for all tables** line over the Added list (issue 1218): the sync every table follows unless its
  entry says its own (the sources file's top `sync:`, `/api/state` `source.sync`), the button that opens its dialog, and
  how many tables have their own sync, which they keep. The dialog reads `GET /api/sync-all` as it opens and offers
  Off, the poll presets and Live (replication), the current one marked, and, when tables have their own sync, a box to
  switch them too, not ticked. Live is greyed out while one of the database's own checks refuses it (wal_level, the
  role, a free slot, a standby on 16+ with no publication named, a named publication that does not exist), each with
  its reason and the SQL that fixes it, as a table's Sync choice says them (issue 1219). When Live is the sync for all
  tables already, it is the ticked current choice. Review changes reads what saving would do
  (`GET /api/sync-all?sync=…`) and lists, before anything is saved, every table whose sync changes, with its size and
  what reading it right away costs: a table whose sync changes is read once at once, a scan of the whole table on the
  database. Each table over 1,000,000 rows that the new poll would scan is listed with that poll's cost and a box, not
  ticked: it keeps the sync it has, written on its own entry, unless ticked, as `mason add` writes `sync: off` for a big
  table under a polling file. Ticking one reads what saving does again. For Live, every added table's checks are read
  in one pass, on one connection, with no row of any table read. Each table that can't use Live is listed with its
  reasons and the SQL that fixes them, and keeps the sync it has, written on its own entry: one a named publication
  lacks (with the `ALTER PUBLICATION … ADD TABLE …` line for the database's owner to run, since Mason never changes a
  named publication), one with no primary key, one with `REPLICA IDENTITY NOTHING`, and, with no publication named, one
  Mason's database user doesn't own (Postgres lets only a table's owner add it to Mason's own publication; a table's
  Sync choice refuses Live for the same reason). The database's warnings, such as no WAL cap, are said there too. Save
  sends `POST /api/sync-all`, the one writer of the sources file, which reads the checks again, and what it did is said
  beside the line. Where the page may not edit the sources file, the line says the sync alone and how many tables have
  their own, dim, with no button, its title the reason.
- **Tables**, **Name a publication…**, under Live's checks in a table's Sync choice and in the Sync for all tables
  dialog (issue 1247): where a publication is what keeps Live from being chosen (a standby, where Mason can't make its
  own; a table Mason's database user doesn't own; a named publication that lacks a table or doesn't exist). It opens a
  dialog that reads `GET /api/publication`: the database's publications, each with whether it is for all tables or how
  many of the added tables it carries, and what it publishes (Live needs insert, update and delete). The person ticks
  one, or types the name of one the tables' owner is about to make. The dialog shows the `CREATE PUBLICATION` for the
  added tables, the one Mason's own setup writes, to run as their owner on the primary. Review reads
  `GET /api/publication?name=…`: what the name carries, each added table it lacks with its
  `ALTER PUBLICATION … ADD TABLE …`, and, where tables are Live already through another publication, that the slot is
  made again and each of them read once whole, with its size. Save sends `POST /api/publication`, which writes
  `publication: <name>` at the top of the sources file and checks the name again. The run reads the new publication
  at once, with no restart. Where the file reads the name from a variable (`publication: ${NAME}`), or names none while
  `PG_PUBLICATION` is set, the page offers nothing and says to set the variable. Where the page may not edit the
  sources file, it says why. `mason publication` does the same from the command line.
- **Tables**, an added table's **sync**, in its Sync column (`Off`, `Every 5 minutes`, `Live (replication)`, as the run
  keeps it now: `/api/state` `tables[].kept`; `Sync: Off` in the note, where the column gave way), with where it comes
  from on a line under it: `all tables` when its entry has no `sync:` of its own and it follows the sources file's
  top `sync:`, `this table only` when it has its own (after a comma in the note: `Sync: Off, all tables`) (`/api/state` `tables[].entry.sync`, null for none; issue 1217).
  The words are a button that opens its **Sync choice**, a
  dialog beside it that reads `GET /api/tables/<table>/sync` once, as it opens (never on a timer: it opens a connection
  to the database), and saves with `POST /api/pick` `{ table, picked: true, sync, keep: true }`, as `mason add <table>
  --sync …` does, writing the entry's `sync:` line alone:
  - **Same as all tables, now …**, first: the table follows the sync for all tables (the file's top `sync:`, else
    Off). Saving it sends `sync: "default"` (`mason add <table> --sync default`), which takes the entry's own `sync:`
    off. It is the current choice whenever the table has no `sync:` of its own. When the sync for all tables is Live
    and this table fails a Live check, it is shown disabled with the checks it fails, unless it is the current choice
    already. For a big table under a polling
    default it shows that poll's cost and asks before saving, as a poll does. A line under it, "Or set this table on
    its own:", leads the choices below, each of which sets this table alone: Off then means off for this table,
    whatever the sync for all tables is, and each is the current choice only while it is the table's own.
  - **Off**, the default: synced once, then only by Sync now. Nothing turns on load on the database unless chosen.
  - **Every 5 minutes, 15 minutes, hour or day** (presets only), each saying it scans the whole table on the database at
    that interval. For a table over 1,000,000 rows, what every interval shares is said once over the choices: the
    table's rows, and how long a scan takes and how that was found (measured, from its first sync, or a guess). Each
    interval then says its own share: how much of the time it keeps one connection busy (in the warning colour at 10 %
    or more), and how often it really runs where a long scan stretches it. The numbers are `pollLoad`'s, the estimate
    `mason add` prints in its own words; the page never shows the CLI's sentence or its flags. Saving one asks first,
    with that cost.
  - **Live (replication)**, the word beside `sync: replication` in the sources file: changes stream from the database's
    change log, with no scans. It can be chosen only when every check passes, else it is shown disabled with each
    failing check in Mason's words and the SQL that fixes it: the table's own (a primary key; not REPLICA IDENTITY
    NOTHING) and the database's — the checks `mason start` holds a replicating sources file to (`wal_level`, a user that
    may replicate, a free replication slot and WAL sender, on a read replica Postgres 16 or newer with
    `hot_standby_feedback`, the WAL cap) and the table in the publication Mason reads. A warning (no
    `max_slot_wal_keep_size`, `hot_standby_feedback` off) refuses nothing, and saving asks first, saying it. The
    dialog says plainly what Live keeps on the database: a replication slot that, while Mason is not reading it, holds
    every byte of WAL written since, until Mason reads it again or the slot is dropped. **Saving reads the database's
    checks again** (`/api/pick`), so a database that changed since the dialog opened is refused, the refusal shown as
    the run words it, and nothing written.

  Where the page may not edit the sources file (`MASON_PROJECT_READONLY=1`, a server's folder it cannot write, or
  `MASON_UI_READ_ONLY=1` without `MASON_UI_READ_ONLY_ALLOW=tables`) the sync is said alone, with no button, the reason
  its title and above the list.
- **Tables**, a table not added: its rows, its key and why it cannot be added as it is. **Add** syncs every column, as
  `mason add <table>` does; **Columns…** opens a form with the same two choices (All columns at first, every box ticked
  under Only these columns); **Name its key…** does the same for a
  table with no primary key.
- **Users** (`#users`), in this order: the list of users, right under the title (and its read-only line), then the add
  box (the add form; and, where it may be opened, a Temporary cloud tunnel) with the card of what it made beside it,
  then **Connect a Postgres client or BI tool** and **Connect an AI agent**, so a card that appears moves nothing
  above it. A person arriving on the page — its address opened, a
  link of the sidebar or another followed — starts with the cursor in the form's **Name**, once the form is written;
  never at a poll's write after that, never at a hash of the page already shown (a tab of the list, a range), never taken from what the person focused since they arrived, never on a touch
  screen (`(pointer: coarse)`, where it would open the keyboard over the page), and not on a read-only page, which has
  no form (a page's `arrive()`, src/web/app.js). The
  form adds a user by name and, where `mason/roles.yml` names roles and reads as it is, a
  **Role** as `mason user add --role` (the roles from `/api/state` `roles`, `mason status --json`'s): the file's
  `default:` is chosen first, marked (default), and sends no role, so the user follows the default as one added with no
  `--role` does; with no default the first choice is no role. The run judges the role, and its refusal is shown. Then
  **Connects from**, a dropdown in `mason user add --help`'s words: **anywhere**, the default, sends no `from` (as
  `mason user add` with no `--from`), with no second question; **only these addresses** shows the address box beside
  it and sends the ranges typed there, comma-separated as `--from a,b` takes them (`192.0.2.0/24, 2001:db8::/32`),
  split at each comma and trimmed. The box keeps its place, unseen, while anywhere is chosen, so nothing in the form
  moves when the choice changes (From… offers the same dropdown). Name, Role, Connects from and **Add a user** are one
  line where the form's card is wide enough (a container of its own, `#add-user-box`: a 1280 px window with or without
  a Role, 900 px without one, where the sidebar is a rail), the address box growing into the rest of the line; below
  that the form wraps by field, a label never apart from its control, the address box under its dropdown on a phone. The page
  never checks a range: the run reads each, and a refused one is shown as the run's refusal. `--set`
  attributes stay the command's. Its password is shown once, in a modal dialog over the page titled **New user added**
  (index.html's one `<dialog id="once">`, opened with `showModal`: the page behind it dimmed and inert, the focus on the
  URL's **Copy**; as wide as its rows up to the window less its gutters, so each **Copy** sits on its value's line and
  only a value too long for the window breaks inside its box, the Copy still beside it; on a phone a sheet the screen's
  width that scrolls inside itself). It closes **only** by its button,
  **I have copied it** — never by Escape nor a click outside it, since the password is kept nowhere once it closes — and
  the focus then returns to the form's **Name**, the new user in the list above. No poll closes or rewrites it: its
  parts are written when it opens and when its status line changes, never while a pointer is pressed, and it stays
  open whichever page a hash followed shows. A refusal of Add a user is said under the form, as before. It shows URL, **User** and Password, in `mason user add`'s order, the URL and the Password
  each with **Copy** and laid out the same way, the User its name as plain text (a field `mason user add --json` does
  not carry is not shown); "Shown once" in the password's row, right of its **Copy** and of the button's height
  (`--control-sm`); and one line, "The password is only shown once", over **I have copied it**. No Database row: the
  URL already carries the database, and the database, host, port and SSL mode are Connect a Postgres client or BI
  tool's on the same page (`mason user add` in a terminal still prints all of them). No psql line: the URL is the same
  thing, pasted after `psql`. Mason keeps no copy, so it is never shown again. With `mason serve`'s MCP endpoint on as
  the user is added (`/api/state` `mcp`), an **MCP URL** row under the URL, the endpoint's address with **Copy**: both
  addresses up front (issue 1155). Under the last of them, across the rows' width, a closed section, **Connect an AI
  agent** (issues 1114, 1155): the page's box of that name, built by the same function (`mcpBody`) with this user's URL,
  its password in it, but for the address, which is the row's. With the endpoint on, the lines per client and the
  sign-in, which names the user ("If the sign-in page asks for a Mason user, sign in as <name>, with the password
  above": an operator's sign-in page may check a Mason password with `mason user check`, docs/POSTGRES-API.md), then
  the `mason mcp` way in its own closed details; off, the `mason mcp` way alone. Its two lines — Claude Code's, then one
  line saying it saves the password in the shell's history and that the JSON in a client's settings file doesn't, then
  the JSON — each with **Copy** and "Shown once" under it. They live as the password does: in the page's memory while
  the dialog is open, dropped at **I have copied it**. The package and the endpoint are the run's as the user was
  added, so a later read never rewrites the dialog; whether a section is open is the page's (`createOpenSet`), so a
  rewrite keeps it. A section's long line scrolls inside its own block, and
  the section never widens the dialog. A field the JSON does not carry (no URL) leaves the section out. A temporary
  cloud tunnel's dialog has no such section: it is for a tool in the cloud, which runs no command on a computer of its
  own. Under the rows, a status line: "Waiting for its first query…" until Mason
  has seen the user — a session of it open (`/api/state` `sessions`), or a statement of it since it was added
  (`/api/users?lastUsed=1` `lastUsedAt`) — then "Connected", held once seen. While it waits, the state is read every
  5 s instead of 30 s.
- **Users**, **Connect a Postgres client or BI tool**: once for the run, where a tool connects — host, port, database
  and SSL mode, each with **Copy**, and the URL with `<user>:<password>` in place, with **Copy** — as `mason status`
  says it, with no psql line (the URL is the same thing, pasted after `psql`). No user's row carries a URL:
  the card shown once when a user is added is the only place its password is copied.
- **Users**, **Connect an AI agent** (issues 1114, 1115, 1155), under it, from the same facts (`/api/state`
  `postgres.shown`, `engine.version`) and `mason serve`'s MCP endpoint (`/api/state` `mcp`), so it says nothing
  `/api/state` cannot. The owner asked it to be easy and intuitive (2026-11-18): fewer words, no tip said twice, nothing
  to read before the address. **With the endpoint on**, every client uses its address: one line ("Add this address to
  your agent, then sign in in your browser."), the address (`MASON_MCP_URL`) with **Copy**, then a line per client
  saying where it goes — **claude.ai and Claude Desktop**: Customize, then Connectors, then Add custom connector;
  **ChatGPT**: turn on Developer mode in its settings, then create an app with the address; **Claude Code**: `claude mcp
  add --transport http mason <url>` with **Copy**, then sign in from `/mcp`; **Cursor**: the server's `url` in
  `~/.cursor/mcp.json`, with **Copy** — then one line of sign-in (paste only the address, leaving any OAuth client ID,
  secret, token or header fields empty; sign in as a Mason user), and one line on where each connects from, for
  Connects from (Claude Code and Cursor from the person's computer; claude.ai, Claude Desktop and ChatGPT from their
  companies' servers). Under them, a closed **For a client that can't sign in in a browser**: the `mason mcp` way below.
  **With it off**, the `mason mcp` way alone: **Claude Code**'s line to run, `claude mcp add mason --env
  MASON_URL="<url>" -- npx -y @mason-data/cli@<version> mcp`, and the JSON for **Claude Desktop, Cursor and others**'
  MCP settings (`npx` as the command, `MASON_URL` in `env`), pretty-printed, each in a block with **Copy**; that a user's
  name and password go in place of `<user>` and `<password>` and that it needs Node 22.13 or later (cli/package.json
  `engines`, held equal by a test); and that claude.ai and ChatGPT on the web can't connect this way yet. **Connects
  from** offers, after anywhere and only these addresses, each hosted agent's published ranges under **A hosted agent's
  servers** (an `<optgroup>`; `/api/state` `addressPresets`, src/cli/address-presets.ts), each named for the product
  that calls from them, "claude.ai" and "ChatGPT on the web" (issue 1155: "Claude (Anthropic)" was taken for Claude
  Code), a choice whose option names it (`preset:<id>`) and sends the ranges the run lists for it, chosen for a user
  whose ranges are exactly a company's; the box hides behind it as behind anywhere, and a line says only
  that agent's connectors connect from them and that Claude Code and Cursor take anywhere or the person's computer's
  address — in From… in the address box's place, in the add form under its line in the line on roles' place (the box
  beside the choice is too narrow there); each in one grid cell with what it replaces, unseen while another is chosen,
  so nothing moves — and a user's row says "from ChatGPT's servers (289
  ranges)", never a wall of CIDRs. The Postgres URL is in the client's environment, never on its command line (`mason mcp` reads
  `MASON_URL`). The package is pinned to the run's version where it is a release npm has (`0.22.0`: the package's, or
  a release image's), so the client runs the same Mason as the server; a checkout's `dev` or an image of main's
  `main-<sha>` leaves it unpinned. It is shown wherever the box above is (a served run and a read-only page too), with
  the same note on a server's page, and not where the run says no URL. A long line scrolls inside its own block, never
  the page (`copyBlock`).
- **Users**, the add box's **Temporary cloud tunnel** (under `mason start` only: never under `mason serve`, whose run
  refuses it, and never on a read-only page, `pageReadOnly`, whatever `MASON_UI_READ_ONLY_ALLOW` still allows; there
  the box is the plain add form, with no segments): `mason share` from the page, for a tool in the cloud that cannot
  reach this machine. It is the same flow as adding a user with another job, so it is the box's second kind: two
  segments on top of the box, **New user** (the form above) and **Temporary cloud tunnel**, a segmented control as the
  time range's, the choice the page's own (not the hash: a form's, not a view's). The two panes sit in one grid cell,
  the one not chosen unseen in its place, so the box keeps the height of the taller and a choice moves nothing on the
  page; each pane is a part of its own (`add-user-box`, `add-share-box`), so a choice rewrites neither, and a name being
  typed stays. The pane: "For a tool in the cloud that can't reach this machine. Opens an address reachable online,
  protected by a login and password of its own, until you stop it. It usually opens in a few seconds." (Mason's own
  part takes well under a second, measured over a stub tunnel; the rest is the tunnel's service. The run gives up
  after 30 s and says so.) Then a **Role** choice where `mason/roles.yml` offers more than one role a share may
  read as (`GET /api/share/choices`, read beside the state while it is offered, as `mason share --role`; each option
  says what it reads), and **Open a cloud tunnel**, held disabled while one opens or is open (one at a time). The click
  is the person's yes, the pane's sentence what they have read before it, and no question follows: `POST /api/share` `{ from: "page", confirmed: true, role? }` opens the same share the command
  opens (src/cli/page-share.ts): the run makes the password and starts the tunnel's client. What it opened is shown
  once in the same modal dialog as New user added, titled **Temporary cloud tunnel**: URL, **Login** (its own, never a
  `mason user`, and never listed or counted among the users) and **Password**, the URL and the Password each with
  **Copy**, "Shown once" beside the password's Copy; that it is online and until when, and what it reads (the card's line,
  below, counting down as the card's does); that the password
  is only shown once and is not saved; and **I have copied it**, its only way out, as a new user's. The password is in
  that one answer alone, kept in the page's memory until the dialog closes (or the share is seen ended, when the
  dialog goes with it). Under the add box a card, titled **Temporary cloud tunnel** on its top edge, shows it live: what a
  BI tool's form asks for, in the order of Connect a Postgres client or BI tool, **Host**, **Port**, **Database** and
  **SSL mode** (always `require`: the share's socket takes TLS alone), each with **Copy**, then the **Login**
  (`/api/state` `share.shares[]`, which carries the database and the SSL mode); that the password was shown once; that
  it is online and until when, and what it reads: with an end (a free tunnel's hour) "Online · ends in 59 min, at
  18:55", the time left counting down at each write of the page as an age counts up (`<time data-tick>`: its text set
  in place, so nothing moves), and "ending now" once the end has passed and the state has not yet seen the tunnel go;
  with no end "Online until you stop it", with no timer; that it also ends within two minutes of closing the page;
  and **Stop**
  (`DELETE /api/share/<user>`), which takes the focus when the dialog closes. After a reload the card is the same.
  While it opens, the card says so. The page holds it by a beat (`POST
  /api/share/<user>/beat`, every 15 s, hidden or not): two minutes without one (the tab closed, crashed or asleep) and
  it, its sessions and the tunnel's client end. How it ended (Stop, the tunnel dropped, from `/api/state`
  `shareEnded`) is said in the card's place, and a refusal there is the run's Failure; the pane is the form again.
  Connect a Postgres client or BI tool says, where it is offered, that a tool in the cloud that can't reach this machine uses Temporary cloud
  tunnel in the box above.
- **Users**, the list: two tabs over the table, a segmented control as the time range's, each with its count —
  **Active** (the default, `#users`: the users not removed, a disabled one among them with its Disabled status) and
  **Removed** (`#users?show=removed`: the removed ones, muted, with Queries alone). The tab is the hash's
  (`parseHash`, `hashOf`), so Back returns to the tab before and nothing is stored; a tab left drops a question, a
  From… or a refusal open beside one of its rows. An empty tab is one quiet line: "No active users. Add one below."
  (on a read-only page "No active users."), "No removed users."; no user at all, the "No users yet" line alone, no
  tabs. Each user's role and, on a line under it, where it connects from ("from" its ranges as `mason
  user list` says them, or "from anywhere": `from` in `mason user list --json`; cut by the column, its whole the
  tooltip), its status (Active, Disabled and when, or Removed), when added, when last
  used, and **Queries**, its statements. A user that no longer connects is flagged with why. **Disable** asks first (in a popover, in `mason
  user disable`'s words), then runs it; a disabled user's button says **Enable** in the same width, and runs `mason user
  enable` at once. The "from …" line is a button: it asks where the user connects from in a popover beside the row's
  actions, the add form's choice opened at its ranges now, and sends `POST /api/users/<name>/from` (`mason user from`:
  the ranges, or `null` for from anywhere, `--any`); the list holds still while it asks, and a refusal is said in the
  popover. **Remove** asks first; a user removed leaves the Active tab at the next write (its own row goes, the
  others keep their order) and is listed under Removed; a refusal beside a user whose row left goes with it. The table keeps its width (no column of its own),
  fits its card in a 1280 px window, and where it scrolls (a narrower window, a phone) a row's actions stay pinned at
  the card's right. A header cell's class (`added`, `status`, `act`, …) is styled only as a cell (`th.added`), never by a
  box's rule of the same name: the New user added card is `.user-added`, so its white and its left border never reach
  the Added header (`tests/web-page.test.ts`, every header class of Users and Tables, and the pinned rule on `.act` alone).
- **Observability › Queries** (`#observability/queries`): the request log, and only that, under one sentence: "Every
  query sent to Mason, newest first." The time range is its only window: no Since box (a `since` in an old hash is
  ignored, the page opening over the range).
- **Queries**, the request log empty: one line, "No queries in the last 15 minutes." (the range's span; "No query passes
  the filters in …" under a filter). Unfiltered, one quiet line under it, "**Create a user** to connect your first
  tool", the words a link to the Users page (`#users`), where the URL is; none where the page makes no user
  (`pageReadOnly`), nor once a filter or an older page is shown. No Connect box.
- **Queries**, the request log: newest first, with a status dot and word per row as `mason logs --requests` says it: Completed,
  Refused (a statement Mason answers as designed, as a Postgres would refuse it: unsupported SQL, a missing relation),
  Failed (Mason's or the machine's fault) or Cancelled. Filter by status (each, or Refused or failed), user, client, a piece of the
  statement's text (**Statement has**) and **Slow (1 s or more)**, with **Filter** and **Clear**. **User** is a dropdown:
  All users (no filter), then the users of `GET /api/users` (`mason user list --json`; read while Queries is shown,
  every 30 s as the Users page reads it, never with `?lastUsed=1`, and on a read-only page too) — the active first,
  then the removed, marked "(removed)", since their statements are still in the log. A choice is sent as `user=<name>`,
  the server's one filter, as a typed name was; a `?user=` the list does not have (a share's own login, a user whose
  record is gone) still filters, the dropdown showing it as one more option, selected; the users not read, the text box
  as before. The filters are one row where they fit (a
  1280 px window), wrapping by field below that; **Older** pages back and **Newest** returns, 40 a page. **Started**, **Duration** and **Rows** sort the page
  shown (said under it: the pages follow the log's order by start). A statement is one or two lines in its row; a row
  opens in place to its whole id, times, bytes sent, statement and error — the first 16 KiB of each, said when cut.
  A statement that reads no synced table (`select 1`, `select now()`, SET, SHOW, a BI tool's catalog queries) is
  answered without the synced data and **not listed** — the protocol's chatter, hundreds a connection from a BI tool — and the
  page says so once, in a small quiet line under the list (empty or not), as `mason logs --requests` says it.
- **Observability › Usage** (`#observability/usage`): every part follows the range. Cards: over the last 15 minutes, the sessions
  connected and the statements running; under any other range, the clients that sent statements in it; then the
  range's statements, failed, p95 and what was sent (bytes, and rows under it), each with a sparkline — the statement
  cards lead to Queries filtered to what they count (all, failed, slow).
- **Usage**, connected: over the last 15 minutes, who is connected now — a row per user and client, the 10 with the most sessions and
  one row for the others; under any other range, who sent statements in it, the most first, with their failed ones,
  sessions and last statement. Each row's **Queries** opens the request log filtered to that user and client.
- **Usage**, running: over the last 15 minutes, each statement running with how long it has run (moving with each poll; when it started is its title) and **Cancel**, which asks first and stops that one statement, as
  `mason cancel` does; under any other range, the slowest statements that completed in it, each with **Queries**.
- **Usage**, unsupported SQL: the statements of the range Mason refused for SQL it does not support, grouped by their
  entry of `docs/SQL-SUPPORT.md` (named, as the page cannot link into the repository), the most refused first — how
  many, when the latest was, who sent them and the latest statement on a line, as `mason status` says them.
- **Usage**, charts and tables: four charts over the range (statements, p95, the size of the synced data, the rows in it), their
  time axis in minutes, hours or days by the range, their values compact (`1.2K`, `3.4 MiB`, `512 ms`) and exact on
  hover; a series with one sample says its value instead. Then each synced table's own size, measured every 10 minutes. The
  samples, newest first (**Time** sorts them), sit behind a closed details, and the process's memory behind another.
- **Observability › Sync events** (`#observability/syncs`): the sync's events of the range — each first sync, each
  failure and recovery, each sync asked by hand (`synced`: `mason sync`, a table's **Sync now**) — newest first (**When**
  turns it round), with when, kind (in words: Manual sync, Full sync, Scheduled sync, Live sync, Scheduled sync failed…;
  the code `mason logs --events` prints is its title), table, reason and, in **Took**, how long a sync took (`570 ms`,
  `7 min 57 s`: `tookMs`, said once, not again at the reason's end; **Took** sorts the longest first). The scheduled syncs that succeed (each poll on
  its schedule, and each minute the stream applied changes, a row a table) are listed only while **Scheduled syncs** is
  ticked, or one of their kinds is chosen: Mason is asked for them then (`?scheduled=1`), so they never push a failure
  out of the newest 500 read. **Failures only** asks Mason for the range's failures alone (`?failed=1`), so every failure
  of the range is listed, whatever else is ticked. A **Kind** (every kind of event) and a **Table** (every added table, whether the range has an event of it or not: one with none says so by its name) narrow the list; 100 are
  written at once, then **Show more**. **Every sync running now is a row of its own at the top** (at the bottom when
  **When** puts the oldest first), read from the state at every poll, so a page opened mid-sync shows it too: a sync
  asked by hand (Manual sync, `syncByHand`), a First sync, a Full sync again (whose columns changed, when they did) and
  the Catch-up after it (`rebuilding`). It says **Syncing…** and, in **Took**, how long it has run so far, ticking.
  While Mason does not answer, that time stands still. The moment the state says a sync ended, its row stops saying
  Syncing…. A sync asked by hand then says what it did (Synced., or why it failed), and a first or full sync that
  synced its table says Synced whole., each with the time it took. Its event as recorded takes the row's place once it
  is read: the events are read once more right after the end, and the row goes after 20 s if no event comes. A sync
  that ended with nothing the state can say (a catch-up, which records no event when it succeeds; a whole read that
  did not finish) loses its row at once. A **Kind** keeps a row when it is a kind the sync ends as (Manual sync and
  Manual sync failed for a sync asked by hand; Full sync and Full sync failed for a first or full sync; Catch-up failed
  for a catch-up), a **Table** when it is its table, and **Failures only** never. A scheduled sync running is not
  listed: the state does not say one, and each takes a moment. The events are read at the range's own rate whatever
  runs.
- **Sync events**, the run's raw log: behind a closed details, for debugging (it has internal tags and paths), newest first. Mason
  is asked for it only while the details is open.

When something is refused, or Mason stops answering, the page says it as the commands do: what is wrong, why, the way
out, and the commands to run next.

## Presentation

The page looks like Mason's own: a mason lays stone and brick course by course, and Mason builds a copy of a Postgres
table by table and keeps it standing. Warm graphite words on a clean stone white, quiet low-contrast surfaces, mortar-grey
hairlines and ONE patina — a desaturated verdigris, the green copper and weathered stone take on — for the accent and
the primary action, used sparingly; in the dark, a calm charcoal slate (never black) with the patina lifted. No big
inverted band: the sidebar's head, the nav's current row, a table's header row and the raw log are tinted surfaces. Mono first —
Geist Mono for the chrome, the labels, the numbers and the tables, Geist Sans for a sentence of prose — under a slab
display face (Zilla Slab) for a page's title, the run's word and a card's number, so the page has a voice of its own
and the data still reads as a tool's printout. Boxes are square, framed in a hairline and lifted by a quiet stone step (a
1 px hairline-tone offset and a soft, low-opacity shadow), a hint of stacked stone and no heavier; a table's header row
is a carved lintel in small capitals on pale stone. The motif stays in the chrome, never on a number: a copy's bar is a
plain line — a thin rounded track and a solid fill to its share, its % at the end as the CLI prints it, a quiet shimmer
while it waits (still under `prefers-reduced-motion`); a state's marker is a small stone block, a page's title stands on a course of bricks, the
Getting-started steps are courses of a wall, an empty state is one quiet line of muted text (`empty`: no box, no
icon, one short sentence, the same on every page), and the mark is an
arch of bricks with its keystone, drawn inline. All of it is borders and boxes: no gradient, no image. A left sidebar
as Vercel's and Supabase's are (Mason, the database's name alone or a server's `MASON_UI_TITLE_FILE` label, a **demo** badge when it is the demo database; the nav,
each link an icon and its label, the one shown a pale stone row with the patina at its edge; at its foot how long ago Mason last
answered — `Updated 3 s ago`, which keeps counting when it stops answering — and the version), the time range as a
segmented control at the top of the Observability views, and on the Overview the run's word beside a big brick, a
grid of KPI cards, then dense tables. While the page's poll fails (Mason stopped, the tunnel closed), what it read
before stays on the page but never reads as current: the shown page's parts are greyed, the Overview's word is grey
with "As of 14:02 UTC. Mason can't be reached." beside it (or "The latest read failed." for a refusal), every other page
says the same line over the banner's Failure, and with nothing read yet the Overview says "Unknown" and why. The
first poll that answers makes it current again (`app.stale()`, src/web/app.js; issue 886). Colour says a state and nothing else — a green, amber, red or gray marker always
beside its word (the failed red a rose, never the accent) — besides the patina accent for focus, links, the current
nav row, a laid brick of the motifs, the primary action and a chart's mark. A copy's bar fills in patina while it copies,
green once served, rose when it failed and amber when not kept current (`--bar-ok/-warn/-bad` on `--bar-track`): tints validated together, in both themes, by the
dataviz skill's `validate_palette.js --pairs all` (each mid-lightness, chroma ≥ 0.10, worst colour-blind ΔE 7.0 light
and 8.5 dark, worst normal-vision ΔE ≥ 17), never colour alone (the copy's word is beside the bar). It follows the system's light or dark theme, and every text colour meets WCAG AA, 4.5:1, on every surface it sits
on in both (the lowest pair 4.63:1 light, 4.64:1 dark; the body text 13.9:1 and 13.1:1).

**The palette, and two alternates.** The accent is a patina because it is a mason's colour that is not brick: the
verdigris on copper and old stone, cool and calm beside the warm stone white, and far in hue from every state (green,
amber, rose). Two alternates are ready as token swaps (both checked for AA; replace these lines in `src/web/app.css`):

| | patina (shipped) | clay rose | bluestone |
|---|---|---|---|
| light `--accent`, `--cta`, `--chart-mark` | `#2b6f70` | `#8d4f4a` | `#41668d` |
| light `--cta-hover` · `--accent-soft` · `--cta-line` | `#235d5e` · `#e2eeed` · `#255f60` | `#79403c` · `#fbeae8` · `#79403c` | `#335578` · `#e7f0f8` · `#335578` |
| light `--brick` (a laid brick) | `#199eaa` | `#199eaa` (kept: a clay brick fails the colour-blind check beside the served green) | `#528ac3` |
| dark `--accent`, `--cta-hover`, `--chart-mark` | `#6cbcb8` | `#e09e97` | `#90b5dc` |
| dark `--cta` · `--accent-soft` · `--cta-fg` | `#5aaba7` · `#1b3434` · `#0d1919` | `#d18882` · `#34211f` · `#1d0e0d` | `#78a3cf` · `#1b2835` · `#0c1520` |
| dark `--brick` | `#1ea2a8` | `#1ea2a8` (kept) | `#528ac3` |

Bluestone's bricks pass the same validator in both themes; clay rose keeps the patina's bricks.

Every colour, space, radius, font and size is a CSS custom property on `:root` in `src/web/app.css` (`--bg`,
`--surface`, `--line`, `--fg`, `--muted`, `--accent`, `--brick`, `--ok`, `--warn`, `--bad`, `--unknown`, `--stone-1/2`,
`--drop`, `--chart-*`, `--font-sans`, `--font-mono`, `--font-display`, `--space-1…7`, `--radius*`, `--text-*`), set again for dark mode, so a page is restyled
by its tokens. The components are helpers of `src/web/shared.js` (`status`, `card`, `cards`, `badge`, `button`,
`panel`, `empty`, `skeleton`, `details`, `sortTh`, `moreRows`, `pop`); the charts, `src/web/charts.js`, each as wide as
its card's content (re-measured whenever that width changes) under its title, inside the card.

**Buttons say what they do**: every button has a visible label (no icon alone); a primary action is filled brick, a
destructive one red-lettered and its confirm filled red; each has hover, focus and disabled states and is at least 28 px
tall; a row's actions sit at its right. **A button that changes something shows that it is working** (`ctx.send`, src/web/app.js; `sendButton` and `failurePop`, src/web/shared.js): from the click until the answer, it says what it is doing (Removing…, Saving…, Opening…), held, in a room as wide as either label, so nothing beside it moves. A second press sends nothing. A failure is a popover beside it, with Dismiss and Escape, that covers no other control (on a phone where every place covers one, a bar at the window's bottom). A request has a deadline (`ASK_MS`, 60 s), so nothing stays busy. A page reads with `ctx.ask`, which refuses any method but GET. A new filter or page of a list keeps the last list shown, greyed, until it is read (`reading`). **Large data stays bounded**: a list of hundreds writes 100 rows and offers
more, a by-client list shows its top 10 and one row for the rest, a long name is cut with its whole the tooltip, a
statement is two lines at most outside its expanded row and 16 KiB in it. **Charts read at every range**: time ticks in
minutes, hours or days by the span, at least 72 px apart; y labels compact in the commands' units, ticks on whole
numbers (powers of 1024 for bytes); the axis starts at zero and is never cut, so a spike keeps its height and the table
under the chart has every value.

**The vendored files, and why.** People run Mason on machines without internet, so the page fetches nothing from
elsewhere — the policy it is served under (`default-src 'self'`) would refuse it anyway. What it uses that Mason did not
write is copied whole into `src/web/vendor/`, pinned to an exact version, with its licence, and served by Mason itself:
the Geist variable fonts (`geist` 1.7.2, SIL Open Font License 1.1; two woff2 files, 138 KiB), the display face
Zilla Slab (`@fontsource/zilla-slab` 5.3.0, SIL Open Font License 1.1; its bold, Latin only, one woff2 file, 26 KiB), Lucide's
nav icons and uPlot (`uplot` 1.6.32, MIT; its ES module and stylesheet, 144 KiB) for the sparklines and small
time-series charts — about 313 KiB in all. `src/web/vendor/README.md` lists them and how one is updated. A chart only adds to the page: every number it draws
is also written as text, and where uPlot does not load the page reads the same.

## How it is opened, and guarded

The page is served by the run's command server, on 127.0.0.1 only. `mason ui` prints its URL with the run's token;
the first visit trades the token for a cookie (HttpOnly, SameSite=Strict, named for the run's port: two projects
running on one machine each keep their own page signed in) and drops it from the address bar, so the page itself
never holds it. Every request is checked for the server's own Host, every change for the page's own
Origin. Each `mason start` makes a new token: after a restart the page says so, and `mason ui` opens it again.
`mason start` prints `Web UI  mason ui` and `mason status` the page's URL without the token; the token is written
nowhere else.

The page names nothing root-absolute: its files, every answer it asks for and every module it imports are relative
to its own address, and the first visit's redirect is too (`./`). So it works unchanged at `/` and under any prefix a
reverse proxy serves it at, with no setting, as long as that address ends in `/` (`https://example.com/tools/mason/`)
and the proxy sends the run's own Host, and its Origin on a change, which the guard checks (`tests/web-page.test.ts`
refuses a root-absolute path).

## On a server

`mason serve` serves the same page, on the server's loopback and nowhere else: nothing about it is public, and no
firewall rule is added for it. From your own machine:

```bash
mason ui --ssh deploy@mason.example.com
mason ui --ssh deploy@mason.example.com --mason "docker exec -i mason-mason-1 mason"   # in a container
mason ui --ssh deploy@mason.example.com --mason "cd /var/lib/mason && mason"           # a folder, or another path
```

It runs your own `ssh`, so your `~/.ssh/config`, keys and SSO apply, and it needs no project on your machine. It opens a
free local port, starts `mason ui --bridge` on the server, opens your browser at `http://127.0.0.1:<port>/`, and stays
in the foreground: **Ctrl-C closes the tunnel**. A dropped connection is reported, exit 1. `--no-open` prints the URL,
and `--json` prints `{ url, port, server, project, version, next }` once and holds the tunnel, the end on stderr.

**How it is built.** The tunnel is ssh's stdin and stdout, not `ssh -L`. A process beside the run reaches the page where it
listens, and every browser connection crosses that one ssh connection as frames (`src/cli/ui-ssh.ts`). So:

- **A container is the same route as a host.** Docker publishes a port to the container's own network address, never
  its loopback, so `-L` would need the page to listen off loopback. It never does: the run has one way to listen
  (`listenOnLoopback`), which takes no address, no setting names one, and `MASON_UI_HOST` set refuses the start. So
  **publish nothing for the page**: `deploy/mason-data/compose.yml` needs no change.
- **The server need not allow TCP forwarding**, and nobody needs to know the page's port. `MASON_UI_PORT` (default
  4039, the next free one when it is held) names it where another service wants that port; a port named is that port,
  or the start is refused.
- **A process on the same machine can have a socket instead.** `MASON_UI_SOCKET=/mason/data/.mason/ui.sock` makes
  `mason serve` serve the page on that Unix socket as well, for a supervisor or a local reverse proxy that should reach
  it without a port published or a `docker exec` per request. The socket is mode 0600, in a folder only Mason's user can
  write (else the start is refused, with the way out); a stale socket a crashed run left is replaced, anything else at
  the path (a file, a link, another user's socket, one a process answers on) is refused and left as it is; it is removed
  on exit. A request on it is judged by the same guard as one through `mason ui --bridge`: it reaches the page with the
  run's token, or as a tunnel opened with that token (its ticket, then its cookie), never for arriving on the socket.
- **A supervisor finds the run's port and token in a file: `MASON_UI_RUN_FILE`.** With
  `MASON_UI_RUN_FILE=/mason/data/.mason/run.json`, `mason serve` writes `{ "port": …, "token": … }` there once it
  answers (before `/healthz` says ready), and nothing else: the page's port and the run's token, which a process on the
  same machine sends as `Authorization: Bearer` to open a tunnel (`POST /api/ui/tunnel`), without reading
  `.mason/config.json`. The token grants what the token grants: the commands' writes (`mason add`, `mason sync`,
  `mason user`) as well as a tunnel. So the file is held to the socket's bar (`src/cli/ui-run-file.ts`): mode 0600 from
  the moment it exists, in a folder only Mason's user can write, never through a link, written whole (a reader finds no
  file or all of it), never over anything but a stale run file of Mason's own (a link, another user's file, a file of
  other content or mode, a run that still answers: refused and left as it is), and removed on exit. `mason start`
  refuses it.
- **`/healthz` says how the page is served, from the start:** `"page": { "socket": "/mason/data/.mason/ui.sock" | null,
  "readOnly": true | false }`, while it is `starting` too, so a supervisor tells a Mason that serves no socket (`null`;
  an older Mason has no `page`) from one still starting. `mason status --json` says `pageSocket` (the path or `null`)
  beside `pageReadOnly`. Neither ever carries the token.
- **`HEAD` answers as `GET` does**, on every route of the page and the API, without the body: routed as the GET, by rule
  (`src/cli/run-server.ts`).
- **A page that only shows: `MASON_UI_READ_ONLY=1`.** For a page shown to someone who should only look (behind a
  reverse proxy, on the socket), `mason serve` with it set makes the page offer no control that changes anything — no
  Add, Remove, Sync, Disable, Enable, Cancel, Add a user or Share, each page saying
  why — and its server refuses every request
  of the page that is not a GET or a HEAD, whatever its path, with "the web page is read-only here" in the failure shape
  (`src/cli/ui-read-only.ts`). Viewing is unchanged. It covers the page alone: a request with the run's token is the
  `mason` commands' (`mason add`, `mason sync`, `mason cancel` beside the server, and the tunnel `mason ui --ssh`
  opens), served as before; `MASON_PROJECT_READONLY=1` is what refuses the commands' edits of the project's files.
  Anything but `0` or `1` refuses the start; `mason start` refuses it.
- **A read-only page that still edits its tables: `MASON_UI_READ_ONLY_ALLOW=tables`.** For a page embedded in a site
  that does the rest itself (its users, say), `MASON_UI_READ_ONLY=1` beside it keeps the Tables page's Add, Columns…,
  Name its key…, Remove, Sync now, Sync for all tables and Name a publication…, and the Overview's Add a table. The server lets through
  exactly those routes (`POST /api/pick`, `POST /api/remove`, `POST /api/sync`, `POST /api/sync-all`, `POST /api/publication`) and refuses every other change of the page as before — a
  user added, disabled, enabled or removed, a statement cancelled, a share, a route added later — with "the web page is
  read-only here" and a `why` that says what is still allowed; the pages for those still say why they offer nothing,
  and `/api/state` says `pageReadOnlyAllow: ["tables"]`. `MASON_PROJECT_READONLY=1` still wins: a project deployed as
  committed offers no Add or Remove and refuses them `409`, as without the allowance (Sync now stays).
- **A read-only page that still manages its users: `MASON_UI_READ_ONLY_ALLOW=users`.** For a site that proxies the page
  and lets its users' changes through its own checks, `MASON_UI_READ_ONLY=1` beside it keeps the Users page's Add a
  user (with its Connects from), its "from …" line, **Disable**, **Enable** and **Remove**, and the Overview's Getting started Add a user. The
  server lets through exactly these routes, each `<name>` exactly one path segment (a user's name, encoded), never a
  prefix:
  - `POST /api/users` (Add a user);
  - `POST /api/users/<name>/disable`, `POST /api/users/<name>/enable`;
  - `POST /api/users/<name>/from` (a user's "from …" line);
  - `DELETE /api/users/<name>` (Remove).

  Every other change of the page is refused as before — a table added, removed or synced, a statement cancelled, a
  share, a route added later — and `/api/state` says `pageReadOnlyAllow: ["users"]`.
- **Both: `MASON_UI_READ_ONLY_ALLOW=tables,users`** (in either order) lets through both lists, and `/api/state` says
  `["tables", "users"]`. The value is a comma list read strictly: `tables`, `users`, or both; set empty, it counts as
  unset. An item that is not one of them (with a `did you mean`, the item named by its place and never quoted), an
  empty item, an area named twice, or the setting beside no `MASON_UI_READ_ONLY=1` refuses the start: an allowance on a
  page that is not read-only says a read-only page was meant and not had. `mason start` refuses it.
- **A link back to the site that links to the page: `MASON_UI_BACK_URL` and `MASON_UI_BACK_LABEL`.** For a page opened
  from another application (a portal, a hosted service's console), `mason serve` with `MASON_UI_BACK_URL` set shows
  "← Back" (or "← " and `MASON_UI_BACK_LABEL`) at the top of the sidebar, above the project, on every page, in the same
  tab; on the icon rail and the phone's bar the arrow alone, the label its name and tooltip. The URL is a path on the
  page's host (`/something`) or an `https://` or `http://` URL with no user or password, printable ASCII, at most 2048
  characters; any other scheme (`javascript:`, `data:`), a `//host`, a backslash, or a path whose dot segments lead to
  `//`, refuses the start, as do a label with a control or format character, of white space alone, past 64
  characters, or set without the URL (`src/cli/ui-back-link.ts`). **A path is read from the host's root, never from the
  path the page is served under**: behind a reverse proxy that serves the page at `https://example.com/mason/`,
  `MASON_UI_BACK_URL=/app` goes to `https://example.com/app`; name the prefix in the path when the link should stay under it. The
  page is given the URL as the URL parser serialises it (`/api/state` `pageBack: { url, label }`, `mason status --json`
  too) and sets it as the link's `href` attribute and the label as its text, never as HTML; the link carries
  `rel="noreferrer"` beside the page's `Referrer-Policy: no-referrer`, so the page's address never reaches the other
  site. It works with `MASON_UI_READ_ONLY=1`; unset, nothing changes. `mason start` refuses both.
- **A sidebar item that links to the host's own page: `MASON_UI_NAV_<ITEM>_URL`.** For a page embedded in a site that
  has its own page for part of what the sidebar shows (its users, say, managed with what Mason does not know), one
  setting per item: `MASON_UI_NAV_OVERVIEW_URL`, `MASON_UI_NAV_TABLES_URL`, `MASON_UI_NAV_USERS_URL`,
  `MASON_UI_NAV_QUERIES_URL`, `MASON_UI_NAV_USAGE_URL`, `MASON_UI_NAV_SYNC_EVENTS_URL`. The item keeps its label and
  icon and links to that URL in the same tab, sending no referrer, on the full sidebar, the icon rail and the phone's
  menu. Every link of Mason's own into that view goes there too — the Overview's Getting started
  step, a card, a client's Queries, a table's sync events, a page's lead — and so does opening the view's address
  (`#users`, `#users?…`, an old one such as `#queries`): the page replaces it with the URL, so Back does not land on it
  again. With the Overview replaced, the page opened with no address shows its first item not replaced. The URL is read
  exactly as `MASON_UI_BACK_URL`'s (`src/cli/ui-back-link.ts`, the one reading): a path from the host's root or an
  `https://` / `http://` URL, printable ASCII, no user or password, at most 2048 characters; anything else refuses the
  start. **A URL whose `#fragment` names a view that is replaced refuses the start too** (`/#tables` beside
  `MASON_UI_NAV_TABLES_URL`, `/?a#queries`, `https://example.com/#status` beside `MASON_UI_NAV_OVERVIEW_URL`, or
  `/#users` as `MASON_UI_NAV_USERS_URL` itself): where the URL is the page itself (a proxy serving it at that path), the
  page would leave one replaced view for another for ever. The fragment is read as the page's router reads the address
  (`src/web/routes.js`, the one list of its hashes, aliases included); a fragment naming a view that is not replaced
  (`/#tables` with Tables kept), or none, is taken. **It is a link, not a refusal**: the run still answers that view's endpoints (`/api/users`), and what a page
  may change is still `MASON_UI_READ_ONLY` and `MASON_UI_READ_ONLY_ALLOW`'s to say — set them beside it when the host's
  page is the only place a change should be made. A `MASON_UI_NAV_*` name that is none of these (`MASON_UI_NAV_USER_URL`)
  refuses the start, with a `did you mean`. `/api/state` and `mason status --json` say `pageNav: { items, links }`
  (`items` by `overview`, `tables`, `users`, `queries`, `usage`, `syncEvents`, each the URL), or `null`.
- **The host's own links in the sidebar: `MASON_UI_NAV_LINKS`.** A JSON list of at most 5 `{ "label", "url" }`, shown
  as a group of their own at the end of the sidebar's nav, each with a link icon, in the same tab, sending no referrer:
  `MASON_UI_NAV_LINKS='[{"label":"Billing","url":"/billing"}]'`. Each URL is read as the link back's, each label as
  `MASON_UI_BACK_LABEL` is (one line of plain text, at most 64 characters, never white space alone) and rendered as
  text, never as HTML. Text that is not JSON, not a list, more than 5 links, an entry that is not an object, has a key
  other than `label` and `url` (named by its place, never quoted) or a key written twice (JSON would keep the last
  silently), or a label or URL that is wrong refuses the start, every problem on one line, naming the entry. `mason start` refuses both settings, as the other `MASON_UI_*` server settings.
  An entry may name a **host view** instead of a link (`{ "label", "view" }`, below): exactly one of `url` and `view`,
  both refused; it counts within the 5.
- **Who is signed in to the host: `MASON_UI_ACCOUNT`.** For a page behind a host that signs people in, the host can
  name who is signed in and link to where they manage their account or sign out:
  `MASON_UI_ACCOUNT='{"label":"ada@example.com","url":"/account"}'`. The label shows at the foot of the sidebar, under
  the nav, beside an account icon, as a link to the URL. It opens in the same tab and sends no referrer, as the link
  back does. On the icon rail the icon shows alone, and the label is its tooltip. On a phone it is in the menu's sheet,
  with the nav. The URL is read exactly as `MASON_UI_BACK_URL`'s. The label is read as `MASON_UI_BACK_LABEL` is: one
  line of plain text, at most 64 characters. It is trimmed, and an empty one is refused. It is shown as text, never as
  HTML. Text that is not JSON, a value that is not an object, a key other than `label` and `url`, a key written twice,
  a value that is not a string, or a label or URL that is wrong refuses the start, every problem on one line
  (`src/cli/ui-account.ts`). `/api/state` and `mason status --json` say `pageAccount: { label, url }`, or `null`.
  Unset, nothing shows. `mason start` refuses it.
- **Where to change a deployed project: `MASON_UI_DEPLOY_DOCS_URL`.** When the project's files are read-only because
  they were deployed (`sourcesReadOnlyKind` `deployed` or `unwritable`), the Tables page says so and links to how to
  change a deployed project. By default that is the README's "Change a deployed project". A host that runs Mason for
  others can link to its own steps instead. The URL is read exactly as `MASON_UI_BACK_URL`'s, and a wrong one refuses
  the start (`src/cli/ui-deploy-docs.ts`). The link opens in the same tab and sends no referrer. `/api/state` and
  `mason status --json` say the URL as `pageDeployDocs`, the README's when unset. `mason start` refuses the setting.
- **The host's views and card: `MASON_UI_NAV_LINKS`' `view`, `MASON_UI_OVERVIEW_CARD`.** See "Host views" below.
- **The page's icon in the browser's tab: `MASON_UI_ICON`.** Set it to a `data:` URL of a PNG or SVG image in base64:
  `MASON_UI_ICON="data:image/svg+xml;base64,$(base64 -w0 icon.svg)"`, or `data:image/png;base64,…`. The image is at
  most 4096 bytes. The run writes it into the page's HTML when it starts, in place of the page's empty icon
  (`<link rel="icon" href="data:,">`). It is inline, so the browser makes no request for it, and the page's
  `img-src 'self' data:` already allows it. Unset, the page is served as before.
  The value is checked strictly, and a wrong one refuses the start (`src/cli/ui-icon.ts`). It must be `data:`, then
  `image/png` or `image/svg+xml`, then `;base64,` and nothing else between. Its base64 must be valid, with only A-Z, a-z,
  0-9, `+`, `/` and its `=` padding: no space and no %-encoding. A PNG must start as a PNG file does. An SVG must be
  UTF-8 text with an `<svg>` element. The message never repeats the value. The icon is not in `/api/state` or `mason
  status --json`: the page has it in its HTML. `mason start` refuses it, as the other `MASON_UI_*` server settings.
- **The label in the header box: `MASON_UI_TITLE_FILE`.** The box at the top of the sidebar shows the database's name.
  An operator who runs several deployments can name each one in their own words instead. Set the setting to a file's
  path, and the file's first line is shown in the box. Every viewer of the page sees it.
  - **It is read again as the page loads.** The run reads the file at its start, each time the page's document is loaded
    (`GET /`), and each time a command asks for the whole state (`/api/state?columns=1`, which `mason status` asks).
    The page's polls of `/api/state` answer what was read last and never touch the file. So an edit shows at the next
    load of the page, with no restart.
  - **It is bounded, and plain text.** The run reads at most the first 1024 bytes, and only from a regular file. A
    folder, a pipe or a device is refused, and a pipe is opened without blocking, so it cannot hang the run. It takes
    the first line (up to `\n`, `\r\n` or `\r`) as strict UTF-8. A control character becomes a space. An invisible
    format character is dropped: a bidi control, a zero-width space, a BOM. The two joiners that emoji and some
    scripts need (U+200C, U+200D) are kept. Runs of white space become one space, and the line is trimmed. A line over
    80 characters is cut on a whole character and ends with "…". The page escapes it: it is text, never HTML.
  - **A failure never breaks the page.** A file that is missing, a folder, a file Mason may not read, bad UTF-8 or an
    empty first line leaves the box showing the database. `mason status` says why on its Web UI label row.
    `mason status --json` says `pageTitle: { label, problem }`, with `problem.code` one of `missing`, `not_a_file`,
    `no_permission`, `not_utf8`, `empty` or `unreadable`. The run's log says each reason once. Neither the state nor
    the log names the file's path, since the page shows both.
  - A file that does not exist yet never refuses the start. A name that is not the setting (`MASON_UI_TITLE`) does, with
    a `did you mean`. `mason start` refuses the setting, as the other `MASON_UI_*` server settings. Unset,
    `/api/state` and `mason status` say nothing of it (`src/cli/ui-title.ts`).
- **In the image, Mason's user is uid 1000, gid 1000 (`node`), and stays so**: an image that changes it names it under
  "Before you upgrade" in its release notes (deploy/mason-data/README.md). A supervisor that creates the folder of the
  socket or the run file makes it owned by `1000:1000`, mode 0700, where the container mounts it (the one folder rule of
  both: owned by Mason's uid, no group or other write, never a link), and checks that the socket or the file is owned by
  uid 1000 before it connects or reads. The run file is 0600 and uid 1000's, so a supervisor reads it as uid 1000 or as
  root, never as another user.
- **Another page's cookie crosses too.** A browser keeps cookies by host, not port, so a local `mason start`'s cookie for
  127.0.0.1 is sent through the tunnel in the Cookie header. Each cookie is named for its port, and the server reads
  only the one for the Host it was asked by, so that one is ignored, though it does reach the server.
- **The bridge ends with your ssh, even when it is stuck.** It ends when its stdin does, and reads stdin on a thread
  of its own (`src/cli/bridge-stdin.ts`): a bridge still running 5 s after its stdin closed, stuck in a call that never
  returned, says so on stderr and is ended (SIGKILL), closing the run's tunnel with it. That thread hands on at most 1
  MiB it has not been told was taken; a bridge stuck 5 s with that much waiting has what follows dropped, so its end is
  still heard, and the tunnel is broken. A bridge that is not stuck but waits for the run's page to take what was sent
  hears the end once the page takes it, or ends with the tunnel when the run ends it.
- **Your access is your SSH access**, then the guard below. There is no new password or login, and ssh carries the
  encryption, so the page needs no TLS of its own.

**The run's token stays on the server.** The bridge reads it as any command there does, opens the tunnel with it, and
sends your machine a ticket: one use, good for 5 minutes, and all the URL carries, because the URL a browser is opened
at is on a command line. The first visit trades it for a cookie holding the tunnel's own session, named for your local
port, and the address loses it. When the tunnel closes, the session is gone, and so is what the guard allowed.

**The guard takes no Host it was not told of.** A tunnel adds `127.0.0.1:<your port>` and `localhost:<your port>`, for as
long as its connection lasts; a DNS-rebinding page still names itself, and is refused by that name. Every change is
checked against that same Origin. The tunnel carries raw TCP to the run's command server, and the guard is what protects
that server: a client chooses its path by the Host it sends, so `Authorization` is refused under a tunnel's Host, and
under the server's own Host it needs the run's token, which never reaches your machine.

**What the page does on a server.** Everything it does under `mason start`, with these differences:

- **Add, Columns…, Name its key… and Remove are absent when the sources file may not or cannot be written** (the
  project deployed as committed, `MASON_PROJECT_READONLY=1`, whose edits `/api/pick` and `/api/remove` refuse; or a
  project folder mounted read-only: `/api/state` `sourcesReadOnly` says why, and the page says it too). Sync now, cancelling a
  statement and the users work as they do on your machine.
- **A closed tunnel says `mason ui --ssh`**, never `mason start`.
- **Connect says what its URL's host is**: the Postgres API's address as the server sees it, often `localhost`, which a
  tool elsewhere replaces with the server's own address. With `MASON_PG_PUBLIC_URL` set (the address a client reaches,
  behind a load balancer or a DNS name: docs/POSTGRES-API.md "The address clients reach"), Connect, the Users page's
  Connect a Postgres client or BI tool and Connect an AI agent, and a user's card, print that address, its port and its `sslmode`, and say nothing of the host
  (`/api/state` `postgres.public`).

`mason ui` on the server itself is refused, naming `--ssh`: nobody sits at a browser there. `mason status` says the same line.

**When it does not connect**, it says so in one report with the way out: `ssh` missing here, the server unreachable (a
firewall rule that names your old IP address is the common cause), `mason` not a command there (`--mason`), a server
older than `--ssh`, no project where ssh lands, Mason not running, or two ends whose bridges differ. Two more show as
`ssh could not reach`, with ssh's own words, and neither is Mason's to change: a `RemoteCommand` in your `~/.ssh/config`
for that Host (ssh refuses it beside a command: give the tunnel a Host without one), and a host-key failure (`Host key
verification failed`: run `ssh <user@server>` once on its own, and check the key before you accept it).

**What has been run.** Real OpenSSH to a real sshd, both on one machine: a key, a login banner and a shell profile that
prints on stdout and stderr, with `AllowTcpForwarding no`, a browser through it, and Mason in a container reached with
`docker exec -i`, its page on that container's loopback. Killing ssh ended the bridge on the server.

**Unverified:** it has not been run across a real network or to a cloud server, and not with a passphrase or a hardware
key, where ssh prompts. Routes that are `ssh` to your `~/.ssh/config` should work without Mason knowing, and **none has
been tried**: SSM Session Manager on EC2, IAP on Compute Engine, Azure Bastion. Port 22 need not be open on those, if
that holds.

Kubernetes has no SSH, and Fargate, Cloud Run, Azure Container Apps, Fly and Railway have tooling of their own: none is
covered.

## Host views

A site that embeds the page (a hosted console behind its proxy) often has facts of its own about the server: its
status, the versions it offers, how to connect from outside. It supplies them as **data**, and the page renders them
**in its own look, inside the page**: the sidebar stays, only the content changes, and switching is as fast as between
the Overview and Tables. Unset, nothing on the page changes.

- **A view in the sidebar**: an entry of `MASON_UI_NAV_LINKS` with `view` in place of `url`,
  `MASON_UI_NAV_LINKS='[{"label":"Server","view":"host/status.json"}]'`. Its link is among the host's links, with a
  panel icon, and shows the view at the page's own address `#host/<n>` (`n` the entry's place in the list, from 1), so
  Back, Forward and a bookmark work and the sidebar marks it as the current page. A `#host/<n>` that names no view (an
  older bookmark, or a page with no host's sidebar) lands on the Overview, as an unknown address always has.
- **A card on the Overview**: `MASON_UI_OVERVIEW_CARD=host/card.json`, the same JSON. It is for what needs the
  person's attention, such as a maintenance notice, a disk warning or the machine being out of reach. So it is drawn
  **first**, above the box and Mason's own cards, at the full width of the page, while getting started too. Its title is
  the card's label, its facts are rows, and its links are under them. Nothing is drawn until the first answer arrives.

**To say "nothing now"**, answer with no sections. The title may be left out then:

```json
{ "refresh": 60, "sections": [] }
```

The Overview then draws no card at all: no box and no title. It reads the path again every `refresh` seconds, so a card
the host adds later shows up on the next read, and goes when the host says nothing again. Without `refresh`, the path
is read once each time the Overview is shown, as any card is, so a card added later shows only when the Overview is
opened again. Give a `refresh` when the card can appear at any time. A view in the sidebar that answers with no
sections says "The host's view has nothing in it.", under its sidebar label when it has no title. A read that fails is
still shown in the card, so a broken host stays visible.

**The path is relative to the page's own address**, and the page reads it with a GET from its own origin, so the CSP's
`default-src 'self'` holds and whatever serves the page answers it: a proxy serving the page at
`https://example.com/mason/` is asked `https://example.com/mason/host/status.json`. On a bare `mason ui` the run's own
server is asked, and answers 404, which the view shows as its failure. The path is read at the start
(`src/cli/ui-host-view.ts` `viewPath`), and refused, naming the setting or the entry and never quoting the value, when
it has a scheme (`https:`, `javascript:`), starts with `//` or `/`, has a `..` segment (written or `%2e`-encoded), a
backslash, a `#fragment`, a character outside printable ASCII, or is past 2048 characters. `mason start` refuses
`MASON_UI_OVERVIEW_CARD`, as the other server settings; `/api/state` and `mason status --json` say `pageNav.links`
(`{ label, view }` among them) and `pageCard` (the path, or null).

**When it is read**: when the view (or the Overview) is shown, and again every `refresh` seconds while it is shown and
the tab is visible, held within 5 s and 1 h; without `refresh`, once each time it is shown. Nothing is cached beyond
that: a view shown again is read again. A read is never awaited by the page's own polling, one is in flight per path at
a time, and one not answered whole within 10 s (headers that never come, a body that drips) is aborted and shown as
the view's failure: a host that hangs holds up neither the run's reads nor another page's.

**The shape** (declared here and held in the page, `src/web/host-view.js` `hostView`):

```json
{
  "title": "Server",
  "refresh": 30,
  "sections": [
    {
      "heading": "Status",
      "facts": [
        { "label": "State", "value": "running", "status": "ok" },
        { "label": "Version", "value": "0.15.0" },
        { "label": "Host", "value": "db.example.com", "copy": true }
      ],
      "text": "Upgrades run in the maintenance window.",
      "links": [
        { "label": "Upgrade available", "url": "/console/upgrade", "primary": true },
        { "label": "Connect from outside", "url": "https://docs.example.com/connect" },
        { "label": "Delete this server", "url": "/console/delete", "danger": true }
      ]
    }
  ]
}
```

- `title` (one line, at most 200 characters): the view's heading, or the card's label. It may be left out only when
  `sections` is empty. `sections`: at most 20, each a
  `heading` (one line), and optionally `facts` (at most 50), `text` (at most 8,000 characters, line breaks kept) and
  `links` (at most 20). `refresh`: seconds, optional.
- A fact is `{ label, value }` (one line each; a value at most 2,000 characters), with `copy: true` for a Copy button
  beside it and `status` `ok`, `warn` or `bad` for the page's own marker beside its word (never colour alone).
- A link is `{ label, url }`, with `primary: true` for the page's primary action, or `danger: true` for a destructive
  one. A danger link looks like the Remove button on the Tables page: red words, and a red tint on hover. It still only
  goes to the host's page, which does the change behind its own sign-in. A link may be primary or danger, not both, and
  each is `true` or `false`. Its URL follows `MASON_UI_BACK_URL`'s
  rules (a path from the host's root, or an `https://` / `http://` URL with no user or password), read in the page by
  `hostLinkUrl`, which `tests/web-page.test.ts` holds to accept nothing the server's `linkUrl` refuses, and to write
  what both take the same: the data arrives when the view is shown, never at the start, so the page reads it itself.
  Its host is held to an explicit pattern too (DNS labels or an IPv6 literal, an optional port; never a `%` or a
  space), before and after the URL parser reads it, since a browser's parser takes hosts Node's refuses. A link that fails them is **left out and
  said** ("1 link left out"), never written. It opens in the same tab, sending no referrer.
- **Every string is shown as text, never as HTML**: a `<script>` in a label reads as `<script>`. There are no forms and
  no buttons that change anything (a change is the site's own page's job, behind its own sign-in); Copy is the one
  button a view writes.
- **An answer the page cannot read is the view's own failure**, in the page's Failure shape, never a blank page: nothing
  answered, not answered whole within 10 s, an answer that is not 2xx, more than 256 KiB, not JSON, or outside the shape (a key the shape does not
  take, a string too long or holding a control character, a list too long, a `status` other than the three). The last
  view read stays under the failure. The card says its failure inside the card.

These facts are the host's, not Mason's: `mason status` does not say them, and the page shows them as the host wrote
them.

## An operator's table edits

An *operator* is a process on the same machine as `mason serve` (a supervisor, or a service that hosts Mason and lets a
project's owner pick tables in its own app). It lists the database's tables and adds or removes them by asking the run,
the way `mason add` and `mason remove` do while Mason is up. So the edit goes through the same catalog checks, the
same sources-file grammar and the same refusals. Never write the sources file by hand beside a run, and never through
the page. Within a release line, these routes keep the shapes below. `tests/cli-operator-tables.test.ts` pins every
status, key and refusal listed here, so changing one is a deliberate contract change, said in the release notes.

**How it reaches the run.** Over `MASON_UI_SOCKET` (or the loopback port), with the port and the token from the file
`MASON_UI_RUN_FILE` names (`{ "port", "token" }`). Every request carries:

- `Host: 127.0.0.1:<port>` (or `localhost:<port>`), with the run file's port, on the socket as well;
- `Authorization: Bearer <token>`, the run's token: it grants the commands' writes, so treat it as `.mason/config.json`
  is treated;
- on a POST, a JSON body of at most 64 KiB. It is read as JSON whatever its `Content-Type`, and no `Origin` is
  needed.

The guard answers before any route, in plain text, not JSON:

- `421` for another Host (`this server answers only as 127.0.0.1:<port> …`);
- `403` for another token (`the Authorization header does not carry this run's token`);
- `403` for no token and no cookie (`this is mason start's command server for the mason command: a request carries the
  run's token (Authorization: Bearer, from .mason/config.json)`).

**`MASON_UI_READ_ONLY=1` refuses the page, not the operator.** A request with no `Authorization` (the page's, by its
cookie) that is not a GET or a HEAD is refused `403` with "the web page is read-only here". A request with the run's
token is served, read-only or not. With `MASON_UI_READ_ONLY_ALLOW=tables`, the page's `POST /api/pick`, `/api/remove` and
`/api/sync` are served too; with `users`, its `POST /api/users`, `POST /api/users/<name>/disable`, `/enable` and `/from`
and `DELETE /api/users/<name>`; and every other change of the page refused. `MASON_PROJECT_READONLY=1` refuses the operator's
edits too (below).

**Every refusal** is `{ "error": <message>, "failure": { "code", "message", "why"?, "fix"?, "next": [{ "command",
"what"? }] } }`, the CLI's failure shape, worded by the code `mason add` and `mason remove` call. `why` and `fix` are
there when the refusal has them. Beside the read-only page's `403`, the status follows the code: `400` `usage`,
`404` `not_found`, `409` `refused`, `500` `failed`. A `500` is the run's own failure (a sources file it cannot read
or write, say), with `mason logs` as its next step, and is said once in the run's log. A body that is not JSON is
`400` (`the body is not JSON: …`).

### The table list: `GET /api/state`

The run's state, lean: no table's columns. `?columns=1` adds them, which is most of its bytes. The parts an operator
reads:

- `tables`: every table of the database the source's user can read, added or not. Each has `table` (`schema.table`),
  `rows` (the catalog's estimate, or null), `bytes`, `key` (its primary key's columns, `[]` for none), `comment`,
  `added`, `reason` (why `mason add` without a key cannot add it: no primary key, with the `--key` to name; null for a
  table that can be added and for one added), `addedColumns` and `copyKey` (what its entry syncs, and the key it names;
  null when not added), `columnCount` (how many columns the table has), an added table's `entry` (its entry as the
  sources file says it: `{ columns, exclude, key, sync }`, `columns` null for every column but `exclude`, `key` null for its
  primary key, `sync` its own `sync:` as the file writes it, or null when it follows the file's for all tables) and `everyColumnLeavesOut` (the columns `mason add <table>` with no `--columns` leaves out: they look
  like secrets), `copy` (its first sync, below, or null) and `error`. A table not added has `estimateBytes`: about
  how many bytes its synced data would take on disk, every column, estimated from the catalog when the run read it
  (null for a table added). An added table short of disk has `diskShort`: `{ code: "disk_short", neededBytes,
  freeBytes, reserveBytes, pendingBytes, estimated }`, its first sync stopped short (`estimated` false), or the
  estimate it was added anyway with until that sync is in (`estimated` true). An added
  table also has `sync`: `state` (`waiting`, `syncing`, `synced`, `behind`, `failed`), `syncedAt`, `syncSeconds`,
  `syncedBy`, `ageSeconds`, `asOf`, `promisedSeconds`, `behindBySeconds`, `behindWhy`, and `syncRefusal`: why `mason
  sync <table>` (Sync now) is refused now, in the words it refuses with (its first sync not finished or failed, being
  read again whole, being caught up), or null when it would run. Once the sync holds it there are
  also `kept` (how it is kept current now: `by` is `poll`, with its `sync`, or `replication` or `recopy`) and `duck`.
  A table synced by hand since the run started also has `syncByHand`, its last such sync (`POST /api/sync`, below).
  While that sync runs the table also has `syncProgress`: `step` (`waiting` for its turn, `starting` its read, `reading` its changed rows,
  `writing` them, `counting` its rows on the database, `deleting` while it reads the database's keys to find the rows
  deleted there, `read` once its part is done), `startedAt` and `seconds` (since the sync began), `changedRows` (the
  changed rows read so far, counted as they arrive), `keysRead` and `keysTotal` (the database's count of its rows, which
  the sync reads anyway), `pieces` (`{ written, of }` for a large set of changes written a piece at a time), and `share`.
  Each is null where it has none. `share` is how much is done where a total is known, the keys read, and null
  otherwise: the page then draws no bar, and never the table's full bar from the sync before.
  While the run's own sync of a table runs, the table has `rebuilding`: `kind` is `copy` (its first sync, or the table
  read again whole) or `catch-up` (the one sync of what changed meanwhile that follows it), and `startedAt` is when it
  began.
- `copy`, null until the sync reaches the table, is `phase` (`copying`, `done` or `failed`), `rowsCopied` (the rows
  read so far, or the copy's rows once done) and `updatedAt` (when it was copied, `""` before). It also has `progress`
  while its chunks are read (`chunksDone`, `chunksTotal`, `reading`, `readingSeconds`, `rowsReading`, `rowsPerSecond`,
  `bytesPerSecond`, `secondsLeft`, `share`), and `retired` when a done copy is in a layout this Mason no longer keeps
  (it serves as it was until it is synced again).
- `source.sync`: the file's own `sync:` (`default`, and `written`), which every entry follows unless its own says
  otherwise, and `own`, how many entries say their own.
- `sourcesReadOnly`: why the page offers no Add or Remove, or null. Either the project is deployed read-only, which
  refuses an edit `409`, or the server cannot write the sources file, which fails an edit `500` `failed`.
- `pageReadOnly`: the page's read-only reason, or null. It does not apply to the operator.
- `pageReadOnlyAllow`: what that page still changes, the areas `MASON_UI_READ_ONLY_ALLOW` names in this order
  (`["tables"]`, `["users"]` or `["tables", "users"]`), else `[]`.
- `pageNav`: the sidebar as the host says it, `{ items, links }` (`MASON_UI_NAV_<ITEM>_URL`, `MASON_UI_NAV_LINKS`; a
  link is `{ label, url }`, a host's view `{ label, view }`), or null. It changes no route the server answers.
- `pageCard`: the path, relative to the page's address, the Overview reads the host's card from
  (`MASON_UI_OVERVIEW_CARD`), or null.

**One table's columns: `GET /api/tables/<table>/columns`**, with `<table>` URL-encoded (`public.orders`). The answer
has `table` and `columns`, each column with `name`, `type`, `nullable`, `comment` and `references` (`{ table, column }`
for a foreign key, else null). A table the catalog lacks is `404` `not_found`. A name that is not properly URL-encoded is
`400` `usage`.

**One table's Sync choice: `GET /api/tables/<table>/sync`** (the Tables page's, read when the choice opens; never part of
the polled `/api/state`), with `<table>` URL-encoded. The answer has `table`; `sync`, its sync now as the sources file
says it (`{ value, from }`, `from` `entry`, `file` or `default`), or null for a table not added; `default`, the sync for
all tables (`{ value, from, cost }`: the file's top `sync:`, `from` `file`, else `off`, `from` `default`; `cost` as a
poll's below, for a big table under a polling default, else null); `rows`; `bigRows` (over
1,000,000 rows: the page asks before saving a poll); `polls`, the polls offered (`{ sync, seconds, cost }`: `poll 5m`,
`poll 15m`, `poll 1h`, `poll 1d`, `cost` the estimate for a big table, else null: `{ rows, scanSeconds, everySeconds,
busyPercent, basis: measured | first-sync | assumed, rowsPerSecond }`); and `live`: `allowed` (no check
refused) and `checks`, each `{ name, state, detail, sql? }` with `state` `ok`, `warn` or `refused` — the table's own
(`primary key`, `replica identity`), then the database's (`wal_level`, `standby`, `replication role`, `slot`, `wal
senders`, `WAL cap`, `publication`), read now over one connection that reads settings, the catalog and the statistics
views, never a row, each statement bounded (`SET LOCAL statement_timeout` 10 s, in one read-only transaction: never a session SET, which a pooler would hand on), and is closed. One read at a time for the whole run;
at a save, a named publication is held to the columns of the entry the save will write. A database that cannot be reached, or whose
checks cannot be read, is one refused check, `database`, never Live allowed; the answer never carries the database's
address. A table the catalog lacks is `404` `not_found`.

### Add a table: `POST /api/pick`

`{ "table": "public.orders", "picked": true, "columns"?: [...], "key"?: [...], "sync"?: "poll 5m", "keep"?: true, "yes"?: true }`:

- `columns`: the columns to sync (the key is always added), or `["*"]` for every one (the default);
- `key`: for a table with no primary key, the NOT NULL columns of a unique index;
- `sync`: `off`, `poll <interval>` or `replication`, in the sources file's grammar, or `default`, which takes the
  entry's own `sync:` off so the table follows the file's (`mason add --sync default`);
- `keep: true` changes only the `sync:` of a table already added; its columns and its `key` stay as they are;
- `yes: true` adds it even when it likely won't fit on disk (`mason add --yes`, the page's Add anyway).

`"picked": false` removes the table, as `POST /api/remove` does with a single name.

The answer is `200` with `table`, `file` (the sources file, absolute), `entry` (its key in the file), `columns`, `exclude`,
`key`, `addedKey` (key columns added to `columns`), `skippedSecrets` (columns that look secret, which every-column
left out), `already` (the file said so already, and nothing was written), `sync` (`{ value, from }`, where `from` is
`entry`, `file` or `default`), `bigOff` (a big table under a polling default, written `sync: off`), `notReplicated`
(why a table under a replication default is polled, or null), `pollCost` (what a frequent poll of a big table costs the
database, or null), `disk` (whether its sync fits on disk: `{ table, estimateBytes, freeBytes, reserveBytes,
pendingBytes, spillSet, resync, fits }`, `fits` false when added with `yes`; `{ table, unknown }` when the free disk
could not be read; null when nothing is synced whole), `referencesWritten` (the foreign keys it wrote as `references:`,
each `{ table, columns, references, targetColumns }`, on the entry of the table that holds it), `referencesLeftOut`
(the foreign keys it did not write, the same with `reason`), and `state`, the lean state after the edit. The table's
first sync starts at once.

| Status | `code` | When |
|---|---|---|
| 400 | `usage` | the body lacks `table` or `picked` (`send { table, picked, columns?, key?, sync?, keep?, yes? }`); `yes` not true or false; `sync`, `columns` or `key` malformed; a column the table lacks; a `key` for a table with a primary key; a `key` that does not tell its rows apart; `sync: replication` for a table that cannot be replicated |
| 404 | `not_found` | `<table> is not a table of <database> that this user can read` |
| 409 | `disk_short` | the table likely won't fit on disk, and `yes` was not sent: `<table> likely won't fit on disk: it needs about …`, with `why` and `fix`, and its numbers beside the failure as `disk` (as in the answer); nothing written |
| 409 | `refused` | no primary key and no `key` (`<table> cannot be added: no primary key: …`); the project's files are read-only (`MASON_PROJECT_READONLY=1`, with `why`, `fix`, `next`); another entry of the file fails against the database (`… fix it first`); the file's `url:` now names another database; a switch to replication the database cannot serve, its checks read again at the save (`<table> cannot be kept current by logical replication from <database>: <checks>`, each with its fix in `why`; nothing written) |

### Remove tables: `POST /api/remove`

`{ "tables": ["orders", "billing.invoices"] }`, each as the file names it or as `schema.table`. The answer is `200`
with `removed` (the tables whose entries were cut, as `schema.table`), `file` (the sources file, absolute),
`referencesRemoved` (the references other entries held to them, taken out: `{ table, columns, references, targetColumns }`)
and `state`, the lean state after the edit. The tables' synced data is dropped at once.

| Status | `code` | When |
|---|---|---|
| 400 | `usage` | `tables` is not a non-empty list of strings (`send { tables: [name, …] }`); a name that is not a table's name |
| 404 | `not_found` | a name the file does not have, with the closest one it has |
| 409 | `refused` | the project's files are read-only; an entry that stays fails against the database; the file's `url:` now names another database |

### The sync for all tables: `GET` and `POST /api/sync-all`

The sources file's top `sync:`, which every table follows unless its entry says its own (issue 1218):

- `GET /api/sync-all`: the choices, `{ now: { value, from }, own, polls, live, file }`: the sync for all tables now
  (`from` `file`, else `default`: none written, so off), the tables with a sync of their own, the polls offered, and
  `live: { allowed, checks }`, the database's own checks of logical replication, read now over one connection (issue
  1219). A refused one keeps Live from being chosen.
- `GET /api/sync-all?sync=poll%201h&switchOwn=1&big=public.events`: what saving it would do, nothing written. `sync`
  is Off, a poll or `replication` in the sources file's grammar, `switchOwn=1` takes the tables' own `sync:` off too,
  and each `big` is a table over 1,000,000 rows ticked to take the poll. The answer is `{ sync, now, own, switchOwn,
  tables, changed, live, file }`: `tables` lists every table whose sync changes and every big table the poll would
  scan, each `{ table, now, after, rows, bytes, big, kept, cannotLive, cost, firstPoll }` (`now` and `after` as
  `{ value, from }`; `kept`: a big table not ticked, or a table that can't use Live, which keeps its sync on its own
  entry; `cannotLive`: for `replication`, the checks that keep the table from it, each `{ name, state, detail, sql? }`,
  else null; `cost` the poll's `pollLoad` for a big table; `firstPoll` what reading it once right away costs, a
  whole-table scan, as `pollLoad`'s `rows`, `scanSeconds` and `basis`, or null). `live` is the database's own checks
  for `replication`, its warnings among them, else null. For `replication` every added table's checks are read in one
  pass over one connection, and a database check that refuses it is `409` `refused`, with each check in `why`, unless
  no table would switch.
- `POST /api/sync-all` `{ "sync": "poll 1h", "switchOwn"?: false, "big"?: [] }`: writes the top `sync:` and each entry
  the plan changes, each line alone, every comment kept, read back before it is written. The answer is the plan with
  `already` (nothing written) and `state`. Refused as an add is: `400` `usage` for a wrong body, `409` `refused` where
  the project's files are read-only, another entry fails against the database, or, for `replication`, the database's
  checks read again at the save refuse it.

### Name the publication Live reads: `GET` and `POST /api/publication`

Where Mason can't make its own publication, Live reads one the tables' owner made, named by `publication: <name>` at
the top of the sources file (issue 1247). `mason publication` asks these routes while Mason runs. Each reads the
database's catalog alone (the publications, the tables they carry, and the columns and replica identity of the added
tables), over one connection, and writes nothing there.
A table's Sync choice and `GET /api/sync-all` carry `live.name` where a refused check named `publication` keeps Live
from being chosen: `{ allowed: true }`, or `{ allowed: false, message, fix }`.

- `GET /api/publication`: `{ file, now, naming, tables, publications, create }`. `now` is the publication named now,
  `{ name, from }` (`file` or `env`), or null for Mason's own. `naming` is `{ allowed: true }`, or `{ allowed: false,
  message, fix }`. `tables` are the added tables a publication must carry. `publications` lists each publication on the
  database but Mason's own, `{ name, allTables, publish, publishesChanges, carries }`. `create` is `{ name, sql }`, the
  `CREATE PUBLICATION` for the added tables under a name not taken.
- `GET /api/publication?name=app_pub`: that name checked, nothing written. `{ name, check, switch, naming, file }`.
  `check` is `{ name, exists, refused, carries, lacks }`: `refused` is `{ problem, sql }` when it can't be read through
  at all (it doesn't exist, or doesn't publish every change), else null; each of `lacks` is `{ table, problem, sql }`
  with the `ALTER PUBLICATION … ADD TABLE …` its owner runs. `switch` is `{ why, tables: [{ table, rows, bytes }] }`
  where tables already stream through another publication, else null.
- `POST /api/publication` `{ "name": "app_pub" }`: writes `publication: app_pub` through the one writer of the sources
  file, every other byte as it was, and the run reads it from then on. The answer is `{ saved: { publication, file,
  already }, check, switch }`. A name that is empty, has space around it, a control character or a `$`, is over 63
  bytes, or is Mason's own is `400` `usage`, nothing written. A file that reads the name from a variable, a set
  `PG_PUBLICATION`, or a project whose files are read-only is `409` `refused`, with the variable to set in `fix`.

### Sync tables now: `POST /api/sync`

`{ "tables": ["public.orders"], "wait"?: true }`, each as `schema.table`. It syncs those tables now, as `mason sync`
does. A sync reads each table whole on the database, so a big table takes minutes. So the answer comes as soon as the
sync has started: `202` with `sync`. It has `id` (a number, new for each sync of this run), `tables` (the tables it
covers), `state`, `startedAt` and `endedAt`. `state` is `syncing`, and `endedAt` is null.

A table whose sync is already running or waiting to start is refused `409` `busy`, at once. A second sync is never
queued behind it. That covers a sync asked by hand before (from the page, `mason sync` or this route), its first sync,
a whole read again, its catch-up, and its poll in the pass the run is making now. A sync asked by hand carries that
sync beside the refusal, as `sync`, and its `message` says when it started.

Follow it in `GET /api/state`. Each table it covers has `syncByHand`, the same object. It says `syncing` until the
sync ends. Then `state` is `synced` with `answer` (`{ at, tables: [{ table, added, updated, deleted, rows, ms }], streamed? }`,
what `mason sync --json` prints), or `failed` with `failure` (`{ code, message }`). The run keeps each table's last
sync by hand until it stops. The sync's events (`GET /api/events`) record each one too, as `synced` or `sync_failed`.

With `wait` true the request is held until the sync ends, and answers `200` with the `answer` above. This is what
`mason sync` sends, on loopback. A proxy in front of the server may close a request held that long.

| Status | `code` | When |
|---|---|---|
| 400 | `usage` | `tables` is not a non-empty list of strings, or `wait` is not true or false (`send { tables: [schema.table, …], wait?: true }`) |
| 404 | `not_found` | a table that is not added (`<table> is not added (mason add adds it)`) |
| 409 | `busy` | a table already syncing (`<table> is already syncing. It started 2 min ago.`, with `sync` beside it and `mason status` next), or whose first sync, whole read again, columns read again, catch-up or scheduled poll is running or waiting to start (`follow: "wait"` beside it when `mason wait` waits for it). Each carries the `fix` `Mason never starts a second sync beside it.` The page says it as progress beside Sync now, never as a failure. |
| 409 | `nothing_yet` | a table whose first sync failed, or that is being compacted |
| 409 | `refused` | a run that reads every table again whole |

A refusal is answered at once, and starts no sync. With `"wait": true`, a sync that fails once started is answered
the same way, or `500` `failed` with the reason.

Nothing an operator asks for is answered or logged with the token. The run logs `added <table> to <file>` and
`removed <table> from <file>`.

## Building it out

The page is plain HTML, CSS and JavaScript modules under `src/web/` — a shell (`app.js`), what the pages share
(`shared.js`), the charts (`charts.js`) and one module per page (`pages/<id>.js`, so pages are built independently) —
with no framework or build step, and its dependencies vendored whole ("Presentation"),
and every page of the full UI renders a command's `--json` shape from an endpoint the server already has (the
statements that ran, the slow and refused statements, a sync on demand).
[`.claude/rules/web-ui.md`](../.claude/rules/web-ui.md) has the rules and the table of what each feature reads.
