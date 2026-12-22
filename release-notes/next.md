The next release's notes, gathered here until its `v<version>.md` is written: a `v*.md` file is itself the release.

## What changes

- **The web page can put a table back on the sync set for all tables.** A table's Sync choice on the Tables page now
  starts with "Same as all tables", which says what that sync is now. Choose it to make the table follow the sync at
  the top of your sources file again. The other choices set the table on its own. A table set to Off on its own stays
  off when the sync for all tables changes. If the sync for all tables is Live and a table can't be kept Live, "Same as
  all tables" is greyed out with the reason.
- **The Tables list says where each table's sync comes from**, under its sync: "all tables" or "this table only".
- **`mason add <table> --sync default` does the same from the command line.** It takes the table's own `sync:` line
  off its entry, so the table follows the file's `sync:`. If that changes how the table syncs, its synced data is kept
  and caught up by one poll, as with any change of `sync:`.
- **The web page can set the sync of every table at once.** The Tables page has a "Sync for all tables" line over the
  Added list. It sets the `sync:` at the top of your sources file to Off or a poll. Tables with a sync of their own
  keep it, unless you tick the box to switch them too. Before it saves, the page lists every table whose sync changes,
  with its size. Mason reads each of those tables once right away, which scans the whole table on your database. A
  table of more than 1,000,000 rows keeps the sync it has unless you tick it, and the page shows what each poll of it
  would cost your database. In a project deployed read-only, the line shows the sync with no button.
- **The "Sync for all tables" line can set every table to Live (replication).** Before it saves, the page checks every
  added table at once, reading only your database's settings and catalog. A table that can't use Live keeps the sync it
  has, on its own entry, and the page lists it with the reason. It also shows the SQL that fixes it, where there is
  some. For a table missing from the publication your sources file names, that is the `ALTER PUBLICATION … ADD TABLE …`
  line for your database's owner to run. Mason never changes a publication you name. If your database can't run Live
  at all, such as with `wal_level` not `logical`, Live is greyed out with the reason and the fix.
- **A table's Sync choice now refuses Live for a table Mason's database user doesn't own, when your sources file names
  no publication.** Mason makes its own publication then, and Postgres lets only a table's owner add the table to one.
  Before, the choice offered Live, and saving it stopped the stream for every replicated table with `must be owner of
  table`. To use Live for such a table, create a publication as its owner and name it at the top of your sources file.
  `mason add <table> --sync replication` refuses it the same way while Mason runs.
- **`mason add <table> --sync` refuses a value with a space that is not a plain space**, such as a no-break space
  pasted from a document. It also suggests `default` for a value close to it, such as `DEFAULT` or `defualt`.
- **`mason deploy` sends nothing when the service says another address serves the replica.** A hosted service may
  serve some replicas at another address than the one `MASON_CLOUD_URL` names. Before, `mason deploy` still sent the
  project to the address it was set to. Now it stops with exit 1, names both addresses, and says what to run:
  `MASON_CLOUD_URL=<address> mason login`, then `mason deploy` again with `MASON_CLOUD_URL` set to that address. A CI
  token stops the same way. Mason never sends your project or your login to that address by itself.
- **`mason replica status` and `mason replica list` say where a replica is served**, when it is not the address you
  asked. Status shows it as a `served at` row, and list on the replica's line. With `--json`, each replica carries
  `service`, which is `null` when the address you asked serves it.
- **After an HTTP 421 (this address does not serve what you asked for), every hosted command says what to do next**:
  set `MASON_CLOUD_URL` to the address the service names, and log in there. Before, it said to run `mason login`.
  `mason deploy` now also stops at a 421 to the question it asks before it sends, so nothing is sent. And a 421 to the
  deploy itself no longer sends your project a second time.
- **A small change to a large table is applied faster when Mason keeps a sorted list of the table's keys.** Mason
  keeps one for lookups by key on a table whose key values are spread through it, such as a random UUID. When a poll
  or the stream writes 50 rows or fewer of such a table, Mason finds the synced rows they replace in that list. It no
  longer reads the table's whole key column for them. Larger changes are applied as before. After the upgrade, Mason
  builds each such list once more, in the background. Until it has, lookups by key and changes to that table read the
  table itself, as they would without a list. You don't need to do anything.

## What was wrong and is now right

- **A lookup by key now finds its row after a table's key moved to another column.** This happened when the key moved
  while Mason ran, and a stop, a crash or a failure cut short the build of the table's new sorted list of keys.
  Afterwards, a lookup by the new key could answer no row or fail. Now Mason builds that list again before it uses it.
- **A whole row of a table an outer join leaves unmatched is now NULL, as in Postgres.** In `a LEFT JOIN b`, a row of
  `a` with no match read `row_to_json(b)` as `{"id":null,…}` and `b::text` as `(,)`. Both are now NULL. So are
  `to_json(b)`, `to_jsonb(b)`, `b` itself, and the element `json_agg(b)` adds. It holds for a RIGHT and a FULL JOIN, a
  nested join, and a subquery or a WITH query that selects its table's primary key, a count or a constant. A subquery
  whose every column may be NULL in a matched row is now refused by name, since Mason cannot tell its unmatched rows.
  Select its primary key too, or name its columns. Such a subquery is still answered where no row can be left
  unmatched, as Postgres decides it. That is a WHERE or an inner join above that is never true for an unmatched row,
  such as `WHERE d.v = 'x' OR d.v = 'y'`, `JOIN o ON o.id = d.a_id` or `WHERE EXISTS (…)`.
  - A subquery that always gives exactly one row is answered when it is joined `ON true`, in any join.
  - It is also answered in a LEFT or RIGHT JOIN on another condition, such as `ON a.id = 1`, when that condition meets
    four rules. It reads none of the subquery's columns. It holds no subquery, such as `EXISTS (…)` or `IN (SELECT …)`.
    Every column it reads is a column of a named table or subquery in the same FROM, never one of a query around it.
    It calls no volatile function, such as `random()`.
  - Any other one-row subquery is refused by name: in a FULL JOIN on a condition other than `true`, unless a WHERE
    leaves no row of it unmatched, or on a condition that breaks one of the four rules.
  - A table's whole row read through a column alias list that renames its columns, such as `b AS bb(a_id, id)`, is
    refused by name. Before, `bb::text` and `row_to_json(bb)` read the columns by the table's names, so `id` read
    `a_id`. Name its columns, or read the table without the list.
- **The whole row of a subquery that names two columns alike now reads each column.** In
  `(SELECT v AS id, a_id, id FROM d) x`, `x::text` and `row_to_json(x)` read the first `id` twice. Now each column
  reads its own value, as in Postgres.
- **Two subqueries with the same name in one query no longer break each other.** This covers a subquery that names
  two columns alike, or two in different case, such as `"T"` and `t`. Another subquery with its name, in a `UNION ALL`
  arm or an `EXISTS`, failed with 42703 or 42804. Now each reads its own columns.
- **On a Postgres 19 source, a query that compared a `pg_lsn` column with a value gave wrong answers.** Postgres 19
  writes a `pg_lsn` with 8 hex digits after the slash (`0/016B3748`, where 18 wrote `0/16B3748`). So `=` and `IN`
  found no rows, and `<>` returned every row. A `pg_lsn` value written in such a query came back in 18's form. Now, in
  a query that reads a synced table, a `pg_lsn` value or parameter is compared and printed as your database writes it,
  whichever form you write it in. A Postgres 18 source answers as before. Some gaps remain:
  - A `pg_lsn[]` parameter is still read as you send it.
  - Most queries that read no synced table are answered as before, by Mason's own Postgres 18. That covers a query
    of no table, unless it sorts or compares text under a collation other than C, and a query of `pg_catalog`'s
    tables. On Postgres 19 such a query writes a `pg_lsn` with fewer than 8 digits after the slash in 18's form,
    whether you write it, bind it as a parameter or compute it. `SELECT '0/1'::pg_lsn` gives `0/1`, where your
    database gives `0/00000001`. Anything that reads that text differs too, such as `'0/1'::pg_lsn::text =
    '0/00000001'`, `length(…)` or md5. Comparisons of `pg_lsn` values, and values with 8 digits after the slash, are
    right. To get your database's form, select the value beside a synced table.
  - If you upgrade your database from 18 to 19 in place, restart Mason afterwards. Rows synced before the upgrade
    keep 18's form until they change, and no `mason sync` reads an unchanged row again. To sync every table again
    from the start, run `mason destroy` and then `mason start`.
- **A table synced with `sync: replication` lost the changes made to it while it was renamed on the database.** A row
  inserted, updated or deleted while the table had another name never reached the synced data, even after the table
  was renamed back and Mason restarted. All the while, `mason status` said the stream was current and `mason sync` said
  there was nothing to sync. Now a table renamed on the database, or moved to another schema, is held, as an entry
  Mason cannot take is held (below). Its line in `mason status` says it is not synced and what to do, and it is never
  said to be current. Its synced data serves as it was. Once it is back under its name, Mason catches it up by one
  poll, with every change made meanwhile. Two tables that swap names are each synced again whole as the table of its
  name.
- **A table synced with `sync: replication` and dropped on the database kept serving its old rows as current.** This
  happened when it was dropped alone, and when it was dropped and made again under its name. The new table's rows
  never reached the synced data, and `mason status`, `mason wait` and `mason sync` said the table was current. The same
  happened when a table was renamed away and another table was renamed into its name. Now Mason looks at the names of
  the replicated tables every 30 seconds, and whenever `mason status`, `mason wait` or `mason sync` asks. A table made
  again under its name is synced again whole as the new table. A dropped table is held until it is back. Neither is
  said to be current meanwhile. If your sources file names a publication that lists its tables, the new table is not
  in it. Mason says so on the table's line, with the line to run.
- **A table that started to be synced with `sync: replication` while a transaction on it was open could lose that
  transaction's changes for good.** This happened when the table was added with `mason add <table> --sync replication`,
  switched to `sync: replication`, or dropped and made again under its name. It also happened when the owner of a
  publication named in your sources file added the table to it. Postgres does not publish what a transaction wrote
  before its table was added to the publication, even when the transaction commits later. Mason's catch-up read ran
  while the transaction was open, so it missed those writes too. `mason status` said the table was synced and streamed
  all the same. Now, before a table is caught up, Mason waits for every transaction that writes it to end. Then it
  catches the table up by one poll. Meanwhile the table is not said to be current. Its line in `mason status`, in its
  `--json` and on the web page says what it waits for. Mason checks again within 30 seconds each time, and takes no
  lock on your tables to do it.
- **A polled table renamed or dropped on the database failed its poll every few seconds** with the engine's error. A
  table renamed during its first sync waited at least 5 minutes after it was renamed back. Now both are held the same
  way, and their sync goes on soon after the table is back under its name.
- **A replicated table renamed on the database stopped the stream for every table** when Mason made its own
  publication. Now the other tables stream on.
- **A table renamed or dropped on the database left `mason status`' list of tables** once Mason read the catalog
  again, so the count read like "3 of 2 added synced". Now it stays on the list, with why it is not synced.
- **A mistake in one table's entry no longer stops Mason keeping the other tables current.** Before, if a column that a
  `columns:` entry lists was renamed on your database, Mason stopped taking the sources file while it ran. From then on,
  a column added to any other table was never synced, and a renamed column elsewhere made that table's polls fail, until
  a restart. Now only the table whose entry is wrong is held. It keeps serving the data it holds, and never syncs the
  renamed column under its new name until your file says so. Its line in `mason status` and on the web page says why,
  and gives the line to write. `mason add <table> --columns …` while Mason runs takes the fixed entry at once. A fix
  made by hand is taken the next time Mason reads the file: at `mason stop && mason start`, at a `mason add` or
  `mason remove`, or when a table's columns change on your database. Mason also checks a held table on your database
  again: a polled one at its poll interval, and a replicated one every minute. A `sync: off` one is checked when you
  run `mason sync <table>`. If the problem is gone there, such as a column renamed back or a unique index a `key:`
  needs restored, the table is synced again. Every other table is kept current as before.
  - A new entry whose table's name differs only in case from a synced table's, such as `Accents` beside `accents`, is
    never synced while Mason runs, wherever you write it in the file. The synced table keeps syncing. The new entry's
    warning says to remove one of the two entries.
  - The warning for a sources file Mason cannot read while it runs said "mason start reads the file again". It now says
    to run `mason stop && mason start`, since `mason start` alone only says Mason is already running.
- **Mason now sends the server name (SNI) on its TLS connections, as libpq does, so a source behind Neon's proxy, or
  another proxy that routes by SNI, can be synced with the URL the provider gives.** Before, Mason sent the name only
  under `sslmode=verify-full`. Under `sslmode=require`, Neon refused Mason's connections with `Endpoint ID is not
  specified`. Now the name goes out under every sslmode that uses TLS, when the host is a name and not an IP address.
  What Mason checks of the server's certificate is unchanged: only `verify-full` checks that it names the host.
- **A source given by an IP address under `sslmode=verify-full` could not be connected to.** On Node 26, which the
  `mason-data` image runs, every connection failed with `Setting the TLS ServerName to an IP address is not
  permitted`. Mason now sends no server name for an IP address, and still checks that the certificate names it.
- **On Postgres 19, one table with a column of a type new in 19 (`oid8`, `regdatabase` or their arrays) stopped every
  query on every table.** Each statement failed with an error that named an internal engine, and `mason status` and
  `mason wait` still said every table was synced and served. Now that table alone is not served, and the others are.
  `mason status`, `mason wait` and the log name its columns and the line to add: `exclude: [<columns>]` on its entry in
  the sources file. A query of it is told the same. Any other type the source has and Mason cannot serve is handled the
  same way.
  - This check does not slow Mason down. Adding tables, and a query on a synced table while they are added, take about
    as long as in the last release. Many tables Mason cannot serve are found in one check, not one after another. If
    the check itself cannot be made, a table it has not checked is not served, and its line in `mason status` says
    why. Mason checks again by itself, soon after, until the check can be made.
- **A query that read a `pg_catalog` or `information_schema` table together with a synced table could give wrong
  rows.** For example, `SELECT count(*) FROM orders JOIN pg_class c ON c.relname = 'orders'` counted each row twice,
  and a join on `pg_namespace` or `pg_type` found no rows. Some such queries failed instead, with an error that named an
  internal engine's setting. Now such a query is refused by name (`Mason gap catalog-beside-synced`), wherever the
  catalog table is read: a join, a subquery, a WITH query, a UNION, or a view of your database that reads one. Query
  the catalog in a statement of its own, and the synced tables in another. A query of `pg_catalog` or
  `information_schema` alone is answered as before, and so is every query a BI tool sends when it connects.
- **Two tables that swap names on your database are each synced again within seconds.** Under `sync: replication`,
  one of the two could fail once and then wait 5 minutes before Mason synced it again, serving its old rows meanwhile.
  `mason status` showed it as failed, with "its catch-up poll failed". Now Mason syncs each table again as the table of
  its name, at once.
- **A polled table renamed on your database is held, and no longer logs a failed poll first.** A poll that was reading
  the table as it was renamed failed with "relation … does not exist". It showed in `mason logs --events` and on the
  table's line until the next poll. Now Mason holds the table as soon as it sees the rename, as it always did after the
  next poll.
