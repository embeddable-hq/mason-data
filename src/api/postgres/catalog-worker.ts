/**
 * THE CATALOG'S WORKER: PGlite (Postgres as WebAssembly) runs HERE, on a worker thread, never on the listener's own
 * (review of #480: a forwarded `SELECT pg_sleep(3600)` froze every other Postgres session, and PGlite ignores
 * `statement_timeout`). The main thread (catalog.ts PgCatalog) posts one request at a
 * time on the port and holds a deadline for it; past the deadline it TERMINATES this thread and starts another, so a
 * statement that never ends costs one instance, not the process.
 *
 * Messages in: `{ id, op: "init", statements, owners?, optional?, facts? }` (start PGlite and run the DDL; a refused
 * statement of no table fails it, the reply naming it, with its place in `statements` as `at` and the catalog's words as
 * `reason`; a refused statement of a table (its `owners`) leaves those tables out, every one found in ONE pass, and the
 * instance stays booted for the next try (`booted`); `facts`: the catalog's own types and collations, read before any
 * DDL (`FACTS_SQL`); the reply names the optional statements refused),
 * `{ id, op: "raw", bytes, at? }` (frontend protocol bytes in, backend bytes out; `at`: the instant the FIRST message
 * runs at, in microseconds since the epoch, `pinnedClock`), `{ id, op: "query", sql }` (rows as
 * objects, for the server's own lookups and the tests), `{ id, op: "close" }`. Every reply carries the id:
 * `{ id, ok: true, bytes | rows }` or `{ id, ok: false, message }`.
 */
import { parentPort } from "node:worker_threads";
import { PGlite } from "@electric-sql/pglite";
import { citext } from "@electric-sql/pglite/contrib/citext";
import { instantWallMs, nowMicros } from "../../lib/instant.ts";

type Request =
  | { id: number; op: "init"; statements: string[]; owners?: string[][]; optional?: string[]; facts?: boolean }
  | { id: number; op: "raw"; bytes: Uint8Array; at?: number }
  | { id: number; op: "query"; sql: string }
  | { id: number; op: "close" };

const port = parentPort;
if (port === null) throw new Error("catalog-worker.ts runs on a worker thread only");

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** a statement of the start's DDL the catalog refused: its place in `statements`, and the catalog's own words */
class DdlRefused extends Error {
  readonly at: number;
  readonly reason: string;
  constructor(message: string, at: number, reason: string, cause: unknown) {
    super(message, { cause });
    this.at = at;
    this.reason = reason;
  }
}
let db: PGlite | null = null;
/** an instance booted whose DDL is not applied (a try that left tables out rolled it back): the next `init` uses it, so
 *  a table the catalog refuses costs a pass of the DDL, never another boot (issue 1206: N + 1 boots for N tables refused) */
let booted: PGlite | null = null;

/**
 * THE CATALOG'S OWN FACTS, read once from an instance before any DDL (catalog.ts `CatalogFacts`, `catalogVerdict`):
 * - `type`: every type of pg_catalog a column can have (no pseudo-type), as format_type spells it;
 * - `btree`: those a primary key or unique index takes, as GetDefaultOpClass picks a default btree operator class:
 *   exactly one of the type's own, else of those it is binary coercible to, exactly one of its category's preferred
 *   type, else exactly one (`character varying` takes text's, its preferred, over `character`'s). Base types only, never
 *   an array, composite, range or enum, which a polymorphic class (array_ops, record_ops …) takes too;
 * - `collatable`: those that take a collation;
 * - `collation`: every collation usable under UTF8, as `[schema, name]`.
 */
const FACTS_SQL = `SELECT 'type' AS k, pg_catalog.format_type(t.oid, NULL) AS v FROM pg_catalog.pg_type t
  WHERE t.typnamespace = 'pg_catalog'::pg_catalog.regnamespace AND t.typisdefined AND t.typtype <> 'p'
UNION ALL SELECT 'btree', pg_catalog.format_type(t.oid, NULL) FROM pg_catalog.pg_type t
  WHERE t.typnamespace = 'pg_catalog'::pg_catalog.regnamespace AND t.typisdefined AND t.typtype = 'b' AND t.typcategory <> 'A' AND CASE
    (SELECT count(*) FROM pg_catalog.pg_opclass o JOIN pg_catalog.pg_am a ON a.oid = o.opcmethod WHERE a.amname = 'btree' AND o.opcdefault AND o.opcintype = t.oid)
    WHEN 1 THEN true
    WHEN 0 THEN (SELECT count(*) FILTER (WHERE p.typispreferred AND p.typcategory = t.typcategory) = 1
        OR (count(*) FILTER (WHERE p.typispreferred AND p.typcategory = t.typcategory) = 0 AND count(*) = 1)
      FROM pg_catalog.pg_opclass o JOIN pg_catalog.pg_am a ON a.oid = o.opcmethod JOIN pg_catalog.pg_type p ON p.oid = o.opcintype
      JOIN pg_catalog.pg_cast c ON c.castsource = t.oid AND c.casttarget = o.opcintype AND c.castmethod = 'b' AND c.castcontext = 'i'
      WHERE a.amname = 'btree' AND o.opcdefault)
    ELSE false END
UNION ALL SELECT 'collatable', pg_catalog.format_type(t.oid, NULL) FROM pg_catalog.pg_type t
  WHERE t.typnamespace = 'pg_catalog'::pg_catalog.regnamespace AND t.typisdefined AND t.typtype <> 'p' AND t.typcollation <> 0
UNION ALL SELECT 'collation', pg_catalog.json_build_array(n.nspname, c.collname)::text FROM pg_catalog.pg_collation c
  JOIN pg_catalog.pg_namespace n ON n.oid = c.collnamespace WHERE c.collencoding IN (-1, pg_catalog.pg_char_to_encoding('UTF8'))`;

/**
 * THE CATALOG'S CLOCK IS THE SESSION'S TRANSACTION'S (GitHub issue 253, review r3 of PR 333): `bytes`' first message
 * (`asSession`'s, which begins the request's transaction) runs with the wall clock PGlite reads held at `at`, the
 * session's instant, and the rest with the real one. Postgres's transaction start is the instant its first message
 * arrived (`xactStartTimestamp`), and every reader of it — now(), CURRENT_TIMESTAMP and the other keywords, a
 * relative word (`'now'`, `'today'`) however it is spelt, computed or bound — reads that one value, so the catalog's
 * transaction instant IS the session's and no statement is rewritten for it. `statement_timestamp()` and
 * `clock_timestamp()` read the real clock, as on Postgres. PGlite's wall clock is `Date.now()`
 * (emscripten's `clock_time_get(CLOCK_REALTIME)`), on this thread alone; the requests are one at a time.
 * The instant is MICROSECONDS, as Postgres's (src/lib/instant.ts, GitHub issues 372, 363): `at` is handed to PGlite
 * as the value it reads back as exactly that microsecond (`instantWallMs`), and the real clock after it is this
 * thread's microsecond clock (`nowMicros`), floored at `at`: the two threads' clocks may disagree inside a
 * millisecond, and `statement_timestamp()` must never read earlier than the transaction's start, as on Postgres.
 */
async function pinnedClock(instance: PGlite, bytes: Uint8Array, at: number): Promise<Uint8Array> {
  // a frame: its type byte, then its length (its own four bytes included)
  const first = 1 + new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(1);
  const wall = Date.now;
  const pinned = instantWallMs(at);
  let head: Uint8Array, tail: Uint8Array;
  try {
    Date.now = () => pinned;
    head = new Uint8Array(await instance.execProtocolRaw(bytes.subarray(0, first)));   // a copy: PGlite may reuse its buffer
    Date.now = () => instantWallMs(Math.max(at, nowMicros(wall)));
    tail = await instance.execProtocolRaw(bytes.subarray(first));
  } finally {
    Date.now = wall;
  }
  const out = new Uint8Array(head.length + tail.length);
  out.set(head, 0);
  out.set(tail, head.length);
  return out;
}

/** a request run at no instant of a session's (the DDL, a parameter's input function): the real clock, in microseconds */
async function microsClock(instance: PGlite, bytes: Uint8Array): Promise<Uint8Array> {
  const wall = Date.now;
  try {
    Date.now = () => instantWallMs(nowMicros(wall));
    return await instance.execProtocolRaw(bytes);
  } finally {
    Date.now = wall;
  }
}

port.on("message", (m: Request) => {
  void (async () => {
    try {
      switch (m.op) {
        case "init": {
          // citext bundled: a copied citext column is declared as itself (catalog.ts `catalogDdl`)
          const instance = booted ?? new PGlite({ extensions: { citext } });
          booted = null;
          await instance.waitReady;
          const facts = m.facts === true ? (await instance.query<{ k: string; v: string }>(FACTS_SQL)).rows : undefined;
          // ONE PASS FINDS EVERY TABLE THE CATALOG REFUSES (issue 1206): the DDL runs in one transaction, each statement
          // under a savepoint. A refused statement of a table leaves its tables out (no statement they own runs after
          // it), and the pass goes on. With any left out, the pass is rolled back and the caller tries again without them
          // (a foreign key to one is a comment then: catalog.ts `catalogDdlOwned`), on this instance, booted once
          const left = new Map<string, { at: number; reason: string }>();
          await instance.exec("BEGIN");
          for (const [at, statement] of m.statements.entries()) {
            // past the tables' statements (the roles' grants, the setup) a table left out is the next try's: those are
            // made from its schema, and a grant on a table left out would fail the start
            if (left.size > 0 && at >= (m.owners?.length ?? 0)) break;
            const owners = m.owners?.[at] ?? [];
            if (owners.some((t) => left.has(t))) continue;
            await instance.exec("SAVEPOINT mason_ddl");
            try {
              await instance.exec(statement);
              await instance.exec("RELEASE SAVEPOINT mason_ddl");
            } catch (e) {
              if (owners.length > 0) {
                await instance.exec("ROLLBACK TO SAVEPOINT mason_ddl");
                for (const t of owners) left.set(t, { at, reason: errorMessage(e) });
                continue;
              }
              // a statement of no table: the half-made instance is discarded (the start failed, said below with the
              // statement); a close that fails is said too
              await instance.close().catch((ce: unknown) => console.error(`catalog worker: the catalog did not close cleanly after a refused DDL: ${errorMessage(ce)}`));
              throw new DdlRefused(`the catalog DDL was refused (${errorMessage(e)}) at:\n${statement}`, at, errorMessage(e), e);
            }
          }
          if (left.size > 0) {
            await instance.exec("ROLLBACK");
            booted = instance;
            port.postMessage({ id: m.id, ok: true, leftOut: [...left].map(([table, r]) => ({ table, ...r })), ...(facts !== undefined ? { facts } : {}) });
            return;
          }
          await instance.exec("COMMIT");
          // a statement the catalog may do without (a source's column default or view, catalog.ts `catalogDefaults`,
          // `catalogViews`): each on its own (a multi-statement one is its own implicit transaction: all or none), in
          // passes while one more stands — a view over a view stands once the other does — and the refused ones named in
          // the reply for the log
          let rest = [...(m.optional ?? [])];
          let refused: Array<{ statement: string; message: string }> = [];
          for (let progress = true; progress && rest.length > 0;) {
            refused = [];
            for (const statement of rest) {
              try { await instance.exec(statement); }
              catch (e) { refused.push({ statement, message: errorMessage(e) }); }
            }
            progress = refused.length < rest.length;
            rest = refused.map((r) => r.statement);
          }
          db = instance;
          port.postMessage({ id: m.id, ok: true, ...(refused.length > 0 ? { refused } : {}), ...(facts !== undefined ? { facts } : {}) });
          return;
        }
        case "raw": {
          if (db === null) throw new Error("the catalog is not started");
          const bytes = m.at === undefined ? await microsClock(db, m.bytes) : await pinnedClock(db, m.bytes, m.at);
          const copy = new Uint8Array(bytes);   // PGlite may reuse its buffer: a copy of our own is transferred
          port.postMessage({ id: m.id, ok: true, bytes: copy }, [copy.buffer]);
          return;
        }
        case "query": {
          if (db === null) throw new Error("the catalog is not started");
          const result = await db.query<Record<string, unknown>>(m.sql);
          port.postMessage({ id: m.id, ok: true, rows: result.rows });
          return;
        }
        case "close": {
          const instance = db ?? booted;
          db = null;
          booted = null;
          if (instance !== null) await instance.close();
          port.postMessage({ id: m.id, ok: true });
          return;
        }
      }
    } catch (e) {
      port.postMessage({ id: m.id, ok: false, message: errorMessage(e), ...(e instanceof DdlRefused ? { at: e.at, reason: e.reason } : {}) });
    }
  })();
});
