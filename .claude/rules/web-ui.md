---
paths:
  - "src/web/**"
  - "tests/web-*.test.ts"
---

<!-- Loaded only when a matching file is read or edited (the paths above). CLAUDE.md lists every rules file. -->

# The web page (`src/web/`, `mason ui`, docs/WEB-UI.md)

A run (`mason start`'s, `mason serve`'s) serves one web page, with six pages in it, from its command server (src/cli/run-server.ts): a SHELL (`src/web/app.js`: a left
sidebar — the project, a nav of links with icons (`renderNav`, `NAV_ICONS`), when it was updated and the version — and one section per page, the one shown chosen by the URL's hash, `#overview` the default) over a module
per page (`src/web/pages/<id>.js`): the OVERVIEW (`status.js`: what `mason status` says), TABLES (what `mason tables`,
`mason add` and `mason remove` do), USERS (what `mason user` does), and OBSERVABILITY's three views, QUERIES, USAGE and
LOGS (docs/OBSERVABILITY.md "Pages" is their spec). All six pages are built on it, under these rules.

- **The hash is the state of the navigation, and an old one never breaks**: a page's `hash` (`overview`,
  `observability/queries`; its id when it says none) and its `?` parameters (`range`, `show`, `slow`, `status`,
  `failures`) are read by ONE function (`parseHash`), written by one (`hashOf`), and a page takes the parameters it knows
  in its `route(params, { doc })`. The hashes of before (`#status`, `#queries`, `#usage`, `#logs`, `#observability`) are
  `ALIASES` (src/web/routes.js, the one list of the page's addresses, which the run's check of `MASON_UI_NAV_*` reads too) of the view they were: a bookmark lands where it did (`tests/web-page.test.ts` holds each).
- **A page with a `parent` is in its group** (`observability`, `GROUPS`): its link is under the group's heading in the
  sidebar (always shown, the current page the view itself, `aria-current`), and its views share
  `ctx.range()` — `RANGES` in src/web/shared.js (Last 15 mins · Last hour · 24 hours · 7 days · 30 days · 90 days, the last 15 minutes by default), each its `since`
  for every endpoint and its usage step; a range past the week is offered only when the run keeps it (`rangeOffered`, from
  `/api/state` `engine.keptDays`), else shown disabled with MASON_HISTORY_DAYS as its reason — kept in the hash (`?range=`), never in storage, and in the group's links;
  the range control is in the view's header row, right of its title (`renderSubnav`, its section's `range-<id>`), never in the sidebar,
  and on a phone it scrolls inside itself (`.range`, the containing block of its `.sr` words too, so they never widen the page). A view builds its paths from
  it, so a change of range is a new read of the view shown alone. **Every range is live**: a read bound to the range
  takes its rate from `rangeEvery(range, everyMs)`, its own rate or the range's `everyMs` where that is slower (24 hours
  every 30 s, a week or more every minute), and `show` marks every read stale, so a range chosen is read at once. The
  control says Live at every range, its title the range's rate. Why: every range ends now, and one read once and held
  still read as stale (the owner, 2026-11-13); a longer range's reads scan more of the logs. Detector:
  tests/web-page.test.ts (the reads due under the last 15 minutes, the hour, the day and the week).

- **A page is a module of its own, registered in three places** (the contract is at the top of src/web/app.js): its
  `page = { id, title, hash?, parent?, create(ctx) }` in `PAGES`, its route `/pages/<id>.js` in `PAGE_ROUTES`, its
  `<section id="page-<id>">` in index.html; what every page uses lives in `src/web/shared.js`. So pages are built in
  parallel without touching each other, and the tests hold the three equal (a module that is no route would not load).

- **One page per concern, rendered from the command server's JSON, in plain English for the person on the page**
  (issue 877): whole sentences with their small words, short ones, common words ("query" where the code says
  "statement"; "sync", never "copy"; never the engine's name), and no sentence that does not help the reader act or
  understand. **The page speaks to its own interface**: it says how to do a thing ON THE PAGE (Sync now, a table's Sync
  button, Enable, the Users page) and names a `mason` command or a file only where the page cannot do it (starting
  Mason, opening the page again, a setting such as MASON_HISTORY_DAYS, a column left out of a table already added). The
  FACTS are the commands' (the same JSON, the same states and numbers). Where the page says a line the CLI prints that
  names no command (a first sync's progress, a table's line, the stream's rows, the totals), it is held EQUAL to the
  CLI's function by a test (`tests/web-page.test.ts`: `copyingText`, `tableLines`, `duration`, `tableFacts`,
  `readinessWord`, `totalsText`, `fileSize`, `bytesText`, `spanText`, `eventLine`, `requestLine`, `queryLines`,
  `syncedReport`'s headline and rows, `streamLines`, `unsupportedLines`, `ago`, `CATCHING_UP`), so the two cannot
  drift. The "mason status" box's Source row is `mason status`'s own, held equal the same way (`sourceRows`).
  Where the CLI's line names a command or a file, the page says it in its own words, held by a test of those
  words: what an add or a remove did (`addedLines`, `removedReport`), what follows a sync (`syncedReport`'s tips), a
  table whose sync is off (`keptAge`), a Disable (`disableEffect`), and the Overview's facts card (`factRows`,
  `factNotes`: the Source, Mason and the disk; `mason status` keeps its fuller rows; the owner, 2026-11-13, kept
  main's card over a table of the CLI's rows; who is connected is the Usage page's, not the card's: the owner, issue
  1111). A line the
  page splits into a table's cells is held equal cell by cell: its cells, read in order, are the CLI's line (spaces aside).
- **Nothing on the page that `mason status --json` (or the command whose `--json` it renders) cannot also say.** A page
  that needs a fact gets it by adding it to the JSON first, computed ONCE on the server (`readiness` is the run's, in
  `/api/state`, src/cli/readiness.ts): the CLI and the page stay equal, and an agent reads what a person sees.
- **A refusal renders as the CLI's Failure: message, why, fix, next** (`renderFailure`; the server's every error answer
  carries `failure`, `sendFailure` in src/cli/run-server.ts). A refusal the page meets is worded by the code that
  refuses, the same code `mason …` calls (`addUser`, `removeUser`, `listUsers` in src/cli/user.ts) — never re-worded,
  never validated a second time in the page (no `pattern=` mirroring a server rule: one grammar, the server's).
- **A page shows what a person reads, and puts the rest behind a closed `<details>`**: a debugging aid (the run's raw
  log, with internal tags and absolute paths; the process's memory; a request's whole id, bytes and statement) is a
  details, and what only a details shows is read only while it is open (the raw log: `toggle`, the page's own state).
  A fact is in ONE place: the Overview has one table of facts (beside the Source under the box's word, which the owner
  asked for in both), the Tables page one list of tables. **A fact the run could
  not read is `unknown` with its reason, never 0, and one it does not say is not shown** (`{ error }` fields of
  `/api/state`: `stream.slotWal`, `engine.restarts`, `disk`, `sessions`).
- **Tables are added and removed through the commands' own endpoints** (the Tables page): the list is
  `GET /api/state` `tables` (`mason tables --json`'s, LEAN: no table's columns — the page polls it every 2 s, and the
  columns were most of it, 3.4 MB at 800 tables of 50; `?columns=1` adds them, which `mason status --json` asks), a
  form's columns are `GET /api/tables/<table>/columns`, read once as Columns… or Name its key… opens, Add is `POST /api/pick` `{ table, picked: true, columns?, key? }`
  (`mason add`, the run's `pick`), Remove is `POST /api/remove` `{ tables }` (`mason remove`), and after either the page
  reads the state again. The columns and the key are TICKED from the table's own columns, never typed: the page sends
  the list as it is, and an empty one as no list (every column; its primary key) — no second grammar of `--columns`.
  Remove asks first, as a user's Remove does. The answer and a refusal are said in a popover beside the row's actions
  (`pop`, below). While a form is
  open or a Remove asks, the list is FROZEN at the state it opened over (`held`, src/web/pages/tables.js: no refresh, however
  long), so a poll never rewrites it under the person; it is written from the latest state again at Add, Cancel or confirm.
  Sync is `POST /api/sync` `{ tables: [name] }` (`mason sync`), answered as the sync starts and followed in `/api/state` `tables[].syncByHand` (Syncing… until it ends, a page reloaded mid-sync too: issue 1007, a big table's sync outlasted a proxy's wait), what it did said beside its Sync as `mason sync` says it, but for its tips, which name the page's Sync now
  (`syncedReport`, src/cli/sync.ts), and written disabled, in its room, its title the reason, while `/api/state`
  `tables[].syncRefusal` says why `mason sync` of it is refused now — the sync's one check, which `pollNow` refuses with
  (`Sync.syncRefusal`, src/duck/sync.ts), never a check of the page's own; the tables are two lists, Added over Not added, each table in the list it was in when the lists were last laid out (`layoutOf`: the page shown, the search or Failed only changed), so a table just added keeps its row; the search box filters both by name, and Failed only lists the failed tables alone, in the page alone (the endpoint returns every table).
- **No framework, no build step, no CDN, nothing fetched from elsewhere**: plain HTML, CSS and ES modules importing each
  other by relative paths, served as they are (cli/build.ts copies `src/**` that is not TypeScript, subfolders too,
  cli/beside.ts), because Mason runs on boxes without internet and the page must work there whole. **A small dependency
  only vendored whole** — its built file(s) and its LICENSE, pinned to an exact version in `src/web/vendor/<name>-<version>/`,
  listed in `src/web/vendor/README.md`, each file a `PAGE_ROUTES` entry, never edited — and **a font only vendored
  (woff2)**, so what the page runs is reviewed, licensed and the same on every box. The CSP (`default-src 'self'`,
  src/cli/security.ts `SECURITY_HEADERS`) is the detector in the browser: a script, style or font from elsewhere does
  not load; `tests/web-page.test.ts` refuses any `http(s)://` and `@import` in every file under src/web/ outside
  vendor/, and allows `url(` ONLY in an `@font-face`, as a relative path to a woff2 under vendor/ that is a route —
  and holds every vendored file to a route, its folder to `<name>-<x.y.z>` with a LICENSE.txt, and the README to listing it.
- **The allowlist is the only way a file is served** (`PAGE_ROUTES`, read once at start by `pageFiles`): a new file is
  a new route there, never a path joined from the URL; `tests/cli-run-server.test.ts` holds every other path, `..` and
  encoded ones included, to the 404 it was, and `tests/cli-package.test.ts` every file under src/web/ to a route.
  **The page names those routes relative to its own URL** (`api/state`, `app.js`, never `/…`), and the guard's redirect
  is relative too (`sameAddress`, src/cli/security.ts), so the page works under any prefix a reverse proxy serves it at
  (issue 746). Detector: tests/web-page.test.ts (no root-absolute path in a file; the fake `fetch` takes `api/…` alone).
- **The guard is the auth, and the page never holds the token** (src/cli/security.ts): `mason ui` prints the URL with
  the run's token once, the first request trades it for an HttpOnly, SameSite=Strict cookie named for the run's port (`mason_dev_<port>`: a
  browser keeps cookies per host, so one name let a second run log the first out) and is redirected to a URL
  without it; every change is checked against the page's Origin. So no login page, no token in JavaScript (the scripts
  read neither `location` — but its hash, the page shown, which never carries the token —, `document.cookie` nor
  storage, but the chosen look's id in look.js: `tests/web-page.test.ts`), and no change to the guard
  without `tests/cli-security.test.ts` and `tests/cli-run-server.test.ts`.
- **On loopback alone, under both runs**: the page listens only through `listenOnLoopback` (src/cli/run-server.ts), which
  takes no address, because off loopback it would need TLS and a login, which are not designed; `MASON_UI_HOST` set
  refuses `mason serve`. `MASON_UI_SOCKET` adds a Unix socket for a process on the same machine (src/cli/ui-socket.ts): 0600, in a folder only Mason's user can write, a stale one replaced and nothing else at the path removed, gone on exit; a request on it is the run's own request behind the same guard, never trusted for arriving there (tests/cli-ui-socket.test.ts). `MASON_UI_RUN_FILE` writes `{ port, token }` for a supervisor beside it to the same bar, whole, once the run answers, gone on exit (src/cli/ui-run-file.ts, tests/cli-ui-run-file.test.ts); `/healthz` says `page: { socket, readOnly }` from the start, never the token. HEAD is GET by rule in the run's server, its body dropped. `mason serve`'s page is reached with `mason ui --ssh` (src/cli/ui-ssh.ts, docs/WEB-UI.md "On a
  server"): a bridge beside the run, over ssh's stdio, never `ssh -L` and never a published port. **A `PageTunnel`
  opened with the run's token (`POST /api/ui/tunnel`, its connection IS the tunnel) is the guard's only way to add a
  Host**: its port's two loopback names, while it lasts, never a wider rule; the laptop gets a one-use ticket, never the
  token. Detectors: tests/cli-ui-ssh.test.ts, tests/cli-security.test.ts. Under `mason serve` a control that could only
  fail is absent (`sourcesReadOnly`; under `MASON_UI_READ_ONLY=1` every control that changes anything, `pageReadOnly`,
  and every request of the page but a GET or a HEAD refused by rule, src/cli/ui-read-only.ts) and a failure the page words itself says `mason ui --ssh` (`overTunnel`).
  `mason ui` refuses a run that serves no page, by asking it, and refuses on a server, naming `--ssh`.
- **Polling, not server-sent events, until a page needs fresher than 2 s** (`POLL_MS`): a poll is a request the guard
  already judges. ONLY THE PAGE SHOWN is asked (and, beside a page that does not read it, the state the sidebar names the project from, once a minute: `SHELL_STATE`), each of its reads at its own rate (`reads()`: `{ path, everyMs }`, the
  rate its data moves; `POLL_MS` or less, every poll), so a page nobody looks at costs the run nothing. A read that
  costs the run a scan is asked as often as it is worth, and the page says so (Queries' `search`, ~0.6 s over 7 days:
  every 30 s, "Refreshed every 30 s while searching", not the newest page's 5 s). It stops when
  the tab is hidden (`document.visibilityState`); no part is written while a pointer is pressed (a row rewritten between
  press and release loses the click); the page's FIRST read failing is the banner, another's is said where it shows;
  and a failed poll keeps the last state
  and says, as a Failure, what to do (the run stopped: `mason start`, then `mason ui`; a cookie of an earlier run:
  `mason ui`).
- **A password is shown once and kept nowhere**: an added user's password, and a temporary cloud tunnel's, lives in the
  page's memory only while its one-time dialog is open (index.html's `<dialog id="once">`), dropped at its "I have copied
  it", the one thing that closes it; never in storage, a URL or a log line (the server logs `user <name> added`, never the password).
  So are the dialog's `mason mcp` lines, which carry it (issues 1114, 1155: its closed "Connect an AI agent", under the
  URLs, each line "Shown once"). The section's body is the Users page's "Connect an AI agent" box's own (`mcpBody`), the
  box's with `<user>:<password>` and the dialog's with the user's URL, so the two cannot drift.
- **Tests assert on what a page WROTE, never geometry**: the renderers are pure functions of the JSON returning HTML
  (`renderStatus`, `renderTables`, `renderUsers`, `renderFailure`, `renderNav`; `renderAdded` and `renderShareOnce`
  the one-time dialog's parts, HTML each), the app runs over a fake
  `fetch` (`createApp`; `show(id)` chooses the page as the hash does), `start` over a fake document and window,
  and the fixtures are the server's own (`runState` over synthetic copies: running, copying, failed, not kept current;
  a stopped run's answers). The helpers run under `node --test`; the page's text is read through `textOf`.

## The presentation (docs/WEB-UI.md "Presentation")

- **The look is Mason's own — a mason's: stone, brick and mortar, laid course by course — from tokens**: warm graphite
  words (`--fg`, never near-black) on a stone white, quiet low-contrast surfaces and mortar-grey hairlines, ONE patina —
  a desaturated verdigris (`--accent`, `--brick`, `--cta`) — for the accent and the primary action, used sparingly; dark
  is charcoal slate (never black) with the patina lifted. No big inverted bands: the sidebar's head, the current nav
  row, a table's header and the raw log are tinted surfaces. Mono first (Geist Mono for the
  chrome, labels, numbers and tables; Geist Sans for a sentence of prose) under a slab display face, Zilla Slab 700,
  for a page's title, the run's word, a card's number and a box's title — so the page reads as a tool's printout with a
  name of its own, not another developer site's. Every colour, space, radius, font and size is a custom property on
  `:root` in src/web/app.css, so a page restyles by tokens and every look comes with it. **A look is one entry of
  `LOOKS` (src/web/look.js) and one rule of colour tokens** (`:root[data-look="<id>"]`; Light's is `:root`, under every
  look): one without a `base` (Dark) sets every colour Light writes, one on Light's base (Colourful) sets only what
  differs, and adding a look changes nothing else. Never a literal colour outside a look's rule: a literal is the one
  place a look forgets. Detector: tests/web-look.test.ts. The Theme control (System, then each look) is at the
  sidebar's foot; System follows `prefers-color-scheme`. `look.js` is a classic script in the head, so the look is set
  before the page is drawn, and it is the one file that touches storage: the chosen look's id, under `mason-look`
  (issue 1237). A page's section and nav item carry `data-page`, so a look can colour each page by `var(--page)`. A
  text colour meets 4.5:1 on every surface it sits on, in every look (the failed red is a rose, never read as the accent);
  the tints of a copy's bar (`--bar-ok/-warn/-bad` beside `--brick`, on `--bar-track`) are validated together by the dataviz
  skill's `validate_palette.js --pairs all` in both themes, and always beside the copy's word.
- **Boxes are square, framed in a hairline, lifted by a quiet stone step** (`--drop`: a 1 px hairline-tone offset and
  a soft low-opacity shadow, never a hard block; a link card's hover lifts a little further): a hint of stacked stone,
  never a heavy stepped shadow. A table's header row is a carved lintel (pale stone, small capitals, a mortar course
  under it); the sidebar's head is the sidebar's own stone over a hairline.
- **The motif is in the chrome, never on a number — and a copy's bar is a plain line**: a thin rounded track and a
  solid fill to the share (`copyBar`, src/web/pages/status.js: a `role="progressbar"` span with its value, label and
  the line's words, its track `aria-hidden`), its % as text at the bar's end as the CLI prints it, the fill the line's
  state (patina copying, green served, amber not kept current, rose failed), waiting a quiet shimmer of the track (never
  under `prefers-reduced-motion`): a patterned bar reads as noise. A state's marker is a small stone block; a page's title
  stands on a course of bricks; the Getting-started steps are courses of a wall; an empty state is one quiet line of
  muted text, one short sentence (`empty`), never a box. All of it is boxes and borders: **no gradient and no image** (`url(` only in an `@font-face`).
  **The mark is Mason's own**: an arch of bricks with its keystone, an inline SVG in index.html in `currentColor`.
- **The sidebar is the nav at every width, never a second one**: 232 px with labels; below 1000 px an icon rail, each
  label its icon's tooltip and still the link's name; below 640 px a top bar whose menu button (`aria-expanded`,
  `aria-controls`) opens the nav as a sheet — focus to its first link; Escape, a click outside, the focus leaving or a link
  followed close it (`start`, held by `tests/web-page.test.ts` over the fake document). index.html's nav is the one
  `renderNav` writes but its icons, so nothing moves when the script writes it. **An icon is Lucide's, vendored whole**
  (`src/web/vendor/lucide-<version>/`, one `.mjs` per icon, the only `.mjs` a module may import), inline through
  `icon(name)` of src/web/shared.js, 16 px, `currentColor`, `aria-hidden` beside its label: a new icon is its file, its
  route, its line in the README and `ICONS`.
- **Colour says a state or is the accent, nothing else**: green ok (ready, synced), amber warn (syncing, waiting),
  red bad (failed, error), gray unknown — always a dot AND the CLI's word (`status(kind, word)`, src/web/shared.js),
  never colour alone; the one accent, the brick, is focus, a link's hover, a laid brick, the primary action and a
  chart's mark (`--chart-mark`, checked against both themes' surfaces). The shadow is the quiet stone step alone:
  the reader's eye goes to what changed state, not to decoration.
- **A component is a helper of src/web/shared.js, not markup copied into a page** (`status`, `card`/`cards`, `badge`,
  `button`, `panel`, `listTable`, `empty`, `skeleton`, `details`, `copyable`, `copyBlock`: a block of code that
  scrolls inside its own box): one place to change how a thing looks, and the tests
  assert on what the helper wrote. A section's heading is index.html's own (it reads before the script runs).
- **A number is text first; a chart is an addition** (src/web/charts.js over the vendored uPlot): every value a chart
  draws is also in a card or a table, a holder is hidden until it is drawn, and when uPlot cannot load the page reads
  whole (said once in the console). So a test, a screen reader and a box where the module fails read the same page.
  A chart is one series (no dual axis), from a zero baseline, made and destroyed by its holder's key (`createCharts`:
  no instance outlives its holder), themed from the `--chart-*` tokens. **A chart stays in its card**: as wide as its
  holder (the card's content) when drawn and whenever that width changes (a `ResizeObserver` per holder, not only the
  window's resize), its title inside the card over it (never set into the frame, where a long title overflows the card).
- **A `<details>` a poll rewrites stays open**: whether it is open is the page's state (`createOpenSet`), keyed by a
  stable id (a request's id, a table's name), written into the HTML by `details(key, …)` — never the element's own,
  which a rewrite replaces. (The raw log's details is the Sync events page's own state, as before.)
- **A fact is in ONE place on the Overview**: the cards carry the copies in all, their rows, the last sync and the copy's file,
  and the facts table does not; the last day's statements, p95, errors and query errors cards are the request
  log's and the run's events' summary at a glance, each linking to the page that lists them in full (Queries, Sync
  events). A card's line says what it counts, all of it: Errors counts every failed event (a sync, a restart, the web
  page's own error), never "sync" alone.
- **Numbers are mono and right-aligned in a column; a table scrolls inside its card on a phone, never the page**: the
  reader compares down a column, and a page that scrolls sideways hides the nav.
- **Every list is written by `listTable`, and a layout test holds every list on every page** (issue 1049). A list of
  rows is a table in its `.list` card (`listTable(cls, inner)` of src/web/shared.js), never a bare table, a `panel` or a
  wrapper of the page's own. The card is as wide as its column. A list with fixed columns sets its least width as
  `--least` for its class (app.css "Lists"), the width at which every column reads whole. Below it the list scrolls
  inside its card, never the page, and a row's actions (`td.act`) stay pinned at the card's right. Why: each page's
  narrow layout was fixed on its own. Sync events squeezed (issue 1038) and then cut its names (issue 1043), while
  Tables and Users scrolled. Detector: tests/web-lists-layout.test.ts loads every page from 320 to 1600 px, in light
  and dark, with long names and messages (tests/web-lists-fixtures.ts, where a new list gets its rows). CI runs it,
  and there it fails rather than skips.
- **A click moves no other row and no column** — a table that moves under the pointer loses the next click:
  a question (a Remove's, a Cancel's), a form (Columns…, Name its key…) and what an action answered are a POPOVER beside
  the button (`pop` and `placePops` of src/web/shared.js: written after the table, `position: fixed`, anchored to the
  row's actions cell by its id, `actId`), never a row inserted and never in the actions' cell. A popover that can be
  closed has an X at its top right (`POP_X`), which presses its own Dismiss or Cancel (`data-pop-close`), never an
  action of its own. An answer, like a
  refusal, stays until it is dismissed — its Dismiss or X, Escape (the page's `dismiss`, when no question is open), or the
  next action's answer or question in its place (two lines a person may act on went mid-read: issue 811). A
  button whose label changes keeps the room of its longest (`ROOMS`: Sync → Syncing… → Synced ✓, Copy → Copied); one
  held while it asks stays where it was, disabled. A change is sent through `ctx.send` and shows busy in its room; its
  failure is a `failurePop` beside its control. Issue 1033 found most actions gave no sign until the answer came, and
  some could be sent twice. The Tables list's columns are FIXED widths (`table-layout: fixed`,
  a width per header class, the name the column that gives, never under 200 px: the less important give way first,
  their facts in the note), every row at least two lines (a table not added keeps its bar's line) and its note under it
  written for every row, empty or not. The note holds only what is long: the progress words, an error, the stream.
  **An added table's columns and its sync are columns of the Added list**, Columns and Sync, each the button that
  opens its form (issue 1110, the owner). They give way last. Where one has, the same button is in the note (`.fold`)
  with an id of its own, the cell's is not displayed, and its popovers are anchored to the one shown (`pop`'s
  `orAnchor`). Why: a control must stay pressable at every width, and one element can sit in one place only. **The Not
  added list has neither column** (`table.catalog.not-added`), since they are always empty there and took room from the
  name. It keeps its own give-way widths. A table added from it keeps its row there until the lists are laid out
  again, with its two buttons in its note. Detector: tests/web-tables-layout.test.ts, both lists. **A table's name and state are never cut** (issue 884, the owner: "otherwise
  we can't see them"): each wraps in its cell, the row growing to fit (detector: tests/web-tables-layout.test.ts). Only an expander the reader opens (a request's
  details, a copy's whole error) pushes rows down — and never widens a column (`.detail-body`). A row's actions never
  wrap (`td.act`) but on a phone, where the Tables and Users lists stack them in a column of their own (a pinned column
  of buttons in a row covered the Users' Role and its From…, which could not be pressed), a list too wide scrolls in its own card (`listTable`, above), and where the list scrolls a row's
  actions stay pinned at its card's right. The detector is `tests/web-page.test.ts` "layout guard" (no row, cell or
  question inserted by any click); walk every page at 1280, 1024, 900 and 375 px measuring rows and columns before and
  after each click (getBoundingClientRect) after a change to a row.
- **Newest first wherever a list is time** (the request log, the sync's events, the raw log, Usage's samples); a chart
  alone reads oldest to newest, left to right. **A column sorts when sorting means something**, by a `sortTh` button
  with `aria-sort`: server-side only where the server pages by that order — the request log's pages follow its cursor
  (start, seq), so Started, Duration and Rows sort THE PAGE SHOWN and the page says so (a sort of the whole log would
  need a cursor per order) — and in the page for a list read whole (the events, the samples).
- **What the page writes is bounded, whatever the data**: a list of hundreds writes a page of rows and `moreRows`
  (Tables 100, the events 100), a by-client list its top 10 and one row for the rest, a long name or value is cut by the
  stylesheet with its whole the `title` (but a Tables name, which wraps whole), a title is at most `TITLE_MAX` characters (`clip`), a statement is one or two
  lines in its cell and the first `STATEMENT_MAX` in its expanded row (`capped`, which says it was cut and where the
  whole is). The tests render these with large fixtures (800 tables of 60-character names, 200 clients, a 64 KiB
  statement, 10,000 requests paged, 500 events, a week of samples with a spike) and hold the caps.
- **A chart's axes read at every range** (src/web/charts.js, pure helpers the tests hold): time ticks by the span
  (`timeTick`: minutes and hours up to two days, then days), at least 72 px apart; y labels compact in the commands'
  units (`compactCount`, `compactBytes` to TiB, `compactMs`) on whole-number or power-of-1024 steps (`axisIncrs`); the
  read-out on hover is exact (the spec's `format`, as the table says it). The y axis starts at zero and is never cut: a
  spike keeps its height, and the table under the chart has every value.
- **No card alone on a row**: `cards()` writes its count (`cards n5`), and the stylesheet lays each count out (one row
  wide; six as three by two, five as three over two; on a phone the odd last card spans the row).

## What the full UI adds

Each is a page over an endpoint that already exists, rendering the shape the command's `--json` prints: the builder
adds pages, not endpoints.

| Feature | Endpoint (src/cli/run-server.ts) | Renders the shape of |
|---|---|---|
| The statements that ran | `GET /api/requests?since=&outcome=&user=&client=&slow=1&search=&before=` | `mason logs --requests --json` |
| The sync's failures and events | `GET /api/events?limit=&since=&failed=1&scheduled=1` | `mason logs --events --json`; the Overview's Errors card counts the last day's (`?failed=1&since=24h`); Sync events' Failures only asks `failed=1`, so no other event takes a failure's place among the newest read |
| Usage over time, each copy's own size | `GET /api/usage?since=&until=&step=` | `mason usage --json` (`samples`, re-bucketed by `step`; `copySizes`) |
| The run's log | `GET /api/logs?lines=&since=` | `mason logs --json` (`lines`: `{ at, text }`) |
| Each table's sync, the copies in all | `GET /api/state` `tables[].sync`, `totals` | `mason status --json` |
| The slow statements | `GET /api/requests?slow=1` (Queries' Slow filter; `GET /api/slow` groups them for `mason status`) | `mason logs --requests --slow --json`; `mason status --json` `slowQueries` |
| The refused statements (the same) | `GET /api/refused` | `mason status --json` `refusedQueries`, `refusedTotal` |
| The unsupported SQL (Usage's panel, over the range; the Overview's line, the last day) | `GET /api/unsupported?since=&limit=` | `mason status --json` `unsupported` (`unsupportedLines`) |
| The copy's progress | `GET /api/state` `tables[].copy.progress`, `readiness` | `mason wait --json` (`tableLine`, `copyingText` already render it) |
| Sync on demand | `POST /api/sync` `{ tables }` | `mason sync --json` |
| A table's columns (the Columns… form) | `GET /api/tables/<table>/columns` (`{ table, columns }`; never in the polled `GET /api/state`, whose `?columns=1` has every table's) | `mason tables <table> --json` `columns` |

## What review probes

Run each probe that applies: the implementer before each push, and the fresh reviewer at each review (CLAUDE.md
"How work is done here"). A new probe is proposed to the owner; each bullet names the PR or issue it was met in.

- A field `mason status --json` gained: shown on the page in the CLI's words, with a fixture that carries it (PR 135).
- Enter or Space on a row's `<summary>`, then Tab: the focus kept on that row (issue 70).
- A cause the page states for a state (a lost slot): one the source can actually tell (issue 74).
- A table's line rendered for every kind that keeps it (`kept.by` poll, replication and recopy) in each state its
  `sync.state` names: a recopied table `public.t` copied 2 h ago against a 120 s promise, so `sync.state` "behind", says
  "behind by 1 h 58 min" and why on the page and on `mason status`'s line alike, painted yellow, never nothing nor the
  word `null` (the state is derived once; the line reads it from `sync` for every kind, never from a kind-keyed branch
  such as `keptAge`): class one-word-state-rendered-by-kind-blind-line (PR 324).
