/**
 * THE CATALOG SIDECAR: a real Postgres inside the process answers a BI tool's introspection. A tool's startup is
 * hundreds of lines over `pg_catalog` and `information_schema` — `format_type`, `pg_get_expr`, `obj_description`,
 * regclass casts, CTEs — and emulating that
 * is a second query engine. So nothing is emulated: `@electric-sql/pglite` (Postgres 18.6 as WebAssembly) holds the
 * copied tables' `PgSchema` (src/api/postgres/schema.ts) as EMPTY tables with their Postgres types, primary keys, a
 * foreign key per foreign key between copied tables and a COMMENT per description, and the server hands it a tool's
 * raw protocol message and forwards the raw reply, Postgres's own bytes. The DuckDB plan is made here too (src/duck/plan.ts:
 * Postgres analyses the statement over these tables).
 *
 * Two halves. `catalogDdl` is pure: the statements that create the schema, pinned by tests/postgres-api/catalog.test.ts
 * so a change to what a tool sees is read in a diff. `PgCatalog` owns the instance, under five rules:
 *
 * - OFF THE MAIN THREAD, WITH A DEADLINE. PGlite runs synchronously inside its WebAssembly, so an instance on the
 *   listener's own thread stopped the event loop for the length of any statement — `SELECT pg_sleep(3600)` from any
 *   session froze every other, and PGlite ignores `statement_timeout` (review of #480). The instance lives on a worker
 *   thread (catalog-worker.ts); every call has `statementMs` to answer, and past it the worker is TERMINATED and
 *   discarded (the call rejects saying so; the next call starts a fresh instance). Its ~820 MB is the worker's, not
 *   the API's heap.
 * - LAZY AND IDLE-STOPPED. An instance costs ~0.8 s to start and ~820 MB resident on Linux (1.5 GB on macOS), too much
 *   for a deployment nobody connects a BI tool to, so it starts on the first `run` and stops after `idleMs` without
 *   one. The idle timer is `unref`'d: it never keeps a process alive.
 * - SERIALISED. PGlite is a single connection; every `run`, `query`, `stop` and `replace` is queued on one chain so
 *   two callers never interleave their protocol messages and the DDL is applied exactly once per start.
 * - THE SCHEMA IS THE CATALOG. When the copied tables change the server calls `replace` with the new schema: the running instance is
 *   stopped and the next `run` starts with the new DDL. There is no ALTER path — a fresh instance is cheaper than
 *   diffing two schemas correctly.
 * - ONE TABLE NEVER STOPS THE OTHERS. A table whose DDL the catalog refuses (a type newer than its Postgres) is left
 *   out and said, and the rest start (`leftOut`, issue 1197). A START FAILURE IS THE CALLER'S. When the WASM cannot
 *   load or a statement of no table is refused, `run` rejects with an Error that says the catalog could not start and
 *   why, and the object is left able to try again (nothing is cached half-started).
 *
 * The instance's TimeZone is UTC (the API treats every time as UTC, §4.8); its search_path is Postgres's default, so
 * `public."orders"` and `orders` both resolve, as a tool expects.
 */
import { randomBytes } from "node:crypto";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { runnable } from "../../lib/runnable.ts";
import { NO_ROLE_CATALOG, type RoleGrants } from "../../duck/grants.ts";
import { renderWhere, tableSql } from "../../duck/row-filter.ts";
import { CATALOG_FACTS } from "./catalog-facts.ts";
import { cstr, frame, splitFrames } from "./protocol.ts";
import { HELD_ROW_INPUT, HELD_TYPE_INPUT, madeTypeName, PG_API_TYPE_SPELLING, typeNameParts, type PgCollation, type PgJoin, type PgSchema, type PgTable } from "./schema.ts";

/** Ten minutes: long enough to outlive a tool's startup burst and a person's pause between two queries. */
const DEFAULT_IDLE_MS = 10 * 60_000;
/** A catalog statement's deadline (`MASON_PG_CATALOG_TIMEOUT_MS`): a tool's introspection answers in milliseconds; a
 *  statement still running after this is runaway, and the instance is discarded. The start (WASM ~0.8 s, the DDL) has
 *  the same budget. */
export const DEFAULT_STATEMENT_MS = 10_000;
/** the start (PGlite's own boot and the whole DDL, a second or more on a loaded host) gets at least this long, whatever
 *  a statement's deadline is: a short statement deadline is for a statement, not for discarding every start */
export const MIN_START_MS = 30_000;

/** A SQL identifier, double-quoted with an inner quote doubled. */
const ident = (name: string): string => `"${name.replaceAll('"', '""')}"`;
const quoteLiteral = (text: string): string => `'${text.replaceAll("'", "''")}'`;
/** A SQL string literal, single-quoted with an inner quote doubled. */
const literal = (text: string): string => `'${text.replaceAll("'", "''")}'`;
/** a table's name in the catalog: its schema (Mason's source schema, else public) and name */
const qualified = (table: PgTable): string => `${table.schema === undefined ? "public" : ident(table.schema)}.${ident(table.name)}`;
/** the table a join names: `<schema>.<table>`, or a bare name in public */
const joinTarget = (schema: PgSchema, table: string): PgTable | undefined =>
  schema.tables.find((t) => `${t.schema ?? "public"}.${t.name}` === table) ?? schema.tables.find((t) => t.schema === undefined && t.name === table);

/**
 * Whether a join can be a FOREIGN KEY in Postgres: a `many_to_one` or `one_to_one` edge (the side that holds the key),
 * to a table in the schema, whose target column is that table's WHOLE primary key or the whole of one of its unique
 * indexes (Postgres refuses a foreign key to a column no unique index covers exactly), from a column this table lists.
 * Any other join is a comment on its column.
 */
function isForeignKey(schema: PgSchema, table: PgTable, join: PgJoin): boolean {
  if (join.relationship !== "many_to_one" && join.relationship !== "one_to_one") return false;
  if (!table.columns.some((c) => c.name === join.on[0])) return false;
  const target = joinTarget(schema, join.table);
  if (target === undefined) return false;
  return [target.primaryKey, ...(target.uniqueKeys ?? []).map((u) => u.columns)].some((k) => k.length === 1 && k[0] === join.on[1]);
}

const joinNote = (join: PgJoin): string => `joins ${join.table} on ${join.on[1]} (${join.relationship})`;

/**
 * THE CATALOG'S DATABASE IS THE ONE A TOOL CONNECTED TO (src/lib/database-name.ts): current_database(), pg_database — pgjdbc's
 * getCatalogs and every TABLE_CAT, DBeaver's navigator — once said the sidecar's own `postgres`. The current
 * database's row is renamed (ALTER DATABASE refuses the current one; the catalog row does not), after moving aside any
 * OTHER database already holding the name — PGlite's `template0` / `template1` — since pg_database's names are unique
 * (#484's review: a name of `template1` failed on pg_database_datname_index and the catalog never started).
 */
export function databaseNameSql(name: string): string[] {
  const q = `'${name.replaceAll("'", "''")}'`;
  return [
    `UPDATE pg_catalog.pg_database SET datname = datname || '_pglite' WHERE datname = ${q} AND datname <> current_database()`,
    `UPDATE pg_catalog.pg_database SET datname = ${q} WHERE datname = current_database()`,
  ];
}

/**
 * The statements that create the schema in Postgres, in the schema's own order: every table (its columns and its
 * primary key), the comments from its descriptions, and — after every table exists, since a constraint may point
 * forward — one foreign key per join that can be one. A join that cannot (a `one_to_many`, a target that is not a whole
 * primary key, a target outside the schema) is a note appended to its column's comment; a join from a column the table
 * does not list has no column to carry it and is noted on the table instead.
 */
export function catalogDdl(schema: PgSchema): string[] {
  return catalogDdlOwned(schema).map((s) => s.statement);
}

/** a table's name as the catalog's DDL knows it: its schema (public when none) and its name, never quoted */
export const tableKey = (t: Pick<PgTable, "schema" | "name">): string => `${t.schema ?? "public"}.${t.name}`;

/**
 * `catalogDdl`'s statements, each with the tables it belongs to (`tableKey`): a table's own statements, a type only its
 * columns use, a foreign key between two. A statement the catalog refuses leaves its tables out, and every other table
 * is served (`PgCatalog`, issue 1197). A statement of no table (a schema, the collations, citext) belongs to none.
 */
export function catalogDdlOwned(schema: PgSchema): Array<{ statement: string; tables: string[] }> {
  const statements: Array<{ statement: string; tables: string[] }> = [];
  const constraints: Array<{ statement: string; tables: string[] }> = [];
  const shared = (statement: string): { statement: string; tables: string[] } => ({ statement, tables: [] });
  // a constraint's name as Postgres chooses one (ChooseConstraintName): `<table>_<column>_fkey`, and a number appended
  // from 1 when a constraint of the table already has it — two joins from one column (the shop's `customers.id` to
  // `latest_orders` and to `latest_status`) are two constraints, and one name for both was refused
  const named = new Set<string>();
  const constraintName = (base: string): string => {
    let name = base;
    for (let n = 1; named.has(name); n++) name = `${base}${n}`;
    named.add(name);
    return name;
  };
  // an extension's type a column has (Mason copies a citext as itself): its extension, which the worker
  // bundles (catalog-worker.ts), before the tables
  if (schema.tables.some((t) => t.columns.some((c) => c.spelled === "citext"))) statements.push(shared("CREATE EXTENSION IF NOT EXISTS citext;"));
  // a source schema the prototype copies from (decision C): created before its tables
  for (const name of [...new Set(schema.tables.map((t) => t.schema).filter((x): x is string => x !== undefined && x !== "public"))]) {
    statements.push(shared(`CREATE SCHEMA IF NOT EXISTS ${ident(name)};`));
  }
  // THE SOURCE'S COLLATIONS (src/duck/collation.ts), before the tables: each the catalog lacks, declared under its name with
  // the source's provider, locale and determinism (a locale PGlite cannot open declared on its root locale: what it
  // MEANS is the source's row of its name, read by the resolver, never this one's), so a column's COLLATE and a
  // statement's resolve as on the source. In pg_catalog, public, a table's schema, or a column's collation's schema
  statements.push(...collationDdl(schema).map(shared));
  // a source enum a column has: the type, its labels in their declared order, before the tables —
  // spelled as the source's format_type spells it (`mood`, `other.level`, `"Odd"`), its schema made first
  const enums = new Map<string, readonly string[]>();
  // one declaration a type, the FIRST column's: the synced tables come first, and src/duck/sync.ts hands a generated
  // table's column its synced type's labels (one source of an enum's labels), so no later column's can replace them
  for (const t of schema.tables) for (const c of t.columns) if (c.enumLabels !== undefined && c.spelled !== undefined && !enums.has(c.spelled.replace(/\[\]$/, ""))) enums.set(c.spelled.replace(/\[\]$/, ""), c.enumLabels);
  // the tables whose columns use a type: a type the catalog refuses leaves them out
  const usedBy = (has: (c: PgTable["columns"][number]) => boolean): string[] => schema.tables.filter((t) => t.columns.some(has)).map(tableKey);
  for (const [type, labels] of enums) {
    const qualifier = typeNameParts(type).schema;
    if (qualifier !== null && qualifier !== '"public"' && qualifier !== "public") statements.push(shared(`CREATE SCHEMA IF NOT EXISTS ${qualifier};`));
    statements.push({ statement: `CREATE TYPE ${type} AS ENUM (${labels.map(literal).join(", ")});`, tables: usedBy((c) => c.enumLabels !== undefined && c.spelled?.replace(/\[\]$/, "") === type) });
  }
  // a type a database made, held as its text: its name, the text's input and output, and nothing over it
  const made = new Map(schema.tables.flatMap((t) => t.columns.filter((c) => c.made !== undefined).map((c) => [madeTypeName(c.spelled!), c.made] as const)));
  [...made].forEach(([type, kind], i) => {
    const input = kind === "row" ? HELD_ROW_INPUT : HELD_TYPE_INPUT;
    const qualifier = typeNameParts(type).schema;
    if (qualifier !== null && qualifier !== '"public"' && qualifier !== "public") statements.push(shared(`CREATE SCHEMA IF NOT EXISTS ${qualifier};`));
    const tables = usedBy((c) => c.made !== undefined && madeTypeName(c.spelled!) === type);
    statements.push(...[`CREATE TYPE ${type};`,
      `CREATE FUNCTION pg_catalog.${input}${i}(cstring) RETURNS ${type} LANGUAGE internal IMMUTABLE STRICT AS 'textin';`,
      `CREATE FUNCTION pg_catalog.mason_held_out${i}(${type}) RETURNS cstring LANGUAGE internal IMMUTABLE STRICT AS 'textout';`,
      `CREATE TYPE ${type} (INPUT = pg_catalog.${input}${i}, OUTPUT = pg_catalog.mason_held_out${i}, LIKE = text);`].map((statement) => ({ statement, tables })));
  });
  for (const table of schema.tables) {
    const own = [tableKey(table)];
    const lines: string[] = [];
    for (const c of table.columns) {
      // a column's own collation: the source's, so Postgres's analysis orders it as the source does
      const collate = c.collation !== undefined ? ` COLLATE ${ident(c.collation.schema)}.${ident(c.collation.name)}` : "";
      lines.push(`${ident(c.name)} ${c.made !== undefined ? `${madeTypeName(c.spelled!)}${c.spelled!.endsWith("[]") ? "[]" : ""}` : c.spelled ?? PG_API_TYPE_SPELLING[c.type]}${collate}${c.notNull === true ? " NOT NULL" : ""}`);
    }
    if (table.primaryKey.length > 0) lines.push(`PRIMARY KEY (${table.primaryKey.map(ident).join(", ")})`);
    statements.push({ statement: `CREATE TABLE ${qualified(table)} (\n  ${lines.join(",\n  ")}\n);`, tables: own });
    // the source's unique indexes, under its names: before the foreign keys that may reference them
    for (const u of table.uniqueKeys ?? []) {
      const cols = `(${u.columns.map(ident).join(", ")})`;
      const nulls = u.nullsNotDistinct ? "NULLS NOT DISTINCT" : "";
      // the two spellings put NULLS NOT DISTINCT on either side of the columns
      statements.push({ statement: u.constraint ? `ALTER TABLE ${qualified(table)} ADD CONSTRAINT ${ident(u.name)} UNIQUE ${nulls} ${cols};`
        : `CREATE UNIQUE INDEX ${ident(u.name)} ON ${qualified(table)} ${cols} ${nulls};`, tables: own });
    }

    const notesOn = new Map<string, string[]>();
    const tableNotes: string[] = [];
    for (const join of table.joins) {
      if (isForeignKey(schema, table, join)) {
        const target = joinTarget(schema, join.table)!;
        constraints.push({ statement:
          `ALTER TABLE ${qualified(table)} ADD CONSTRAINT ${ident(constraintName(`${table.name}_${join.on[0]}_fkey`))}` +
            ` FOREIGN KEY (${ident(join.on[0])}) REFERENCES ${qualified(target)} (${ident(join.on[1])});`, tables: [...new Set([...own, tableKey(target)])] });
      } else if (table.columns.some((c) => c.name === join.on[0])) {
        notesOn.set(join.on[0], [...(notesOn.get(join.on[0]) ?? []), joinNote(join)]);
      } else {
        tableNotes.push(`${join.on[0]} ${joinNote(join)}`);
      }
    }

    const tableComment = [table.description, ...tableNotes].filter((s): s is string => s !== undefined && s !== "").join("; ");
    if (tableComment !== "") statements.push({ statement: `COMMENT ON TABLE ${qualified(table)} IS ${literal(tableComment)};`, tables: own });
    for (const c of table.columns) {
      const parts = [c.description, ...(notesOn.get(c.name) ?? [])].filter((s): s is string => s !== undefined && s !== "");
      if (parts.length > 0) statements.push({ statement: `COMMENT ON COLUMN ${qualified(table)}.${ident(c.name)} IS ${literal(parts.join("; "))};`, tables: own });
    }
  }
  return [...statements, ...constraints];
}

/** the source's collations `collationDdl` declares: in pg_catalog, public, a table's schema, or a column's collation's */
function declaredCollations(schema: PgSchema): PgCollation[] {
  const used = schema.tables.flatMap((t) => t.columns.flatMap((c) => c.collation !== undefined ? [c.collation] : []));
  const schemas = new Set(["pg_catalog", "public", ...schema.tables.map((t) => t.schema ?? "public"), ...used.map((c) => c.schema)]);
  return (schema.collations ?? []).filter((c) => c.provider !== "d" && schemas.has(c.schema));
}

/**
 * THE SOURCE'S COLLATIONS THE CATALOG LACKS, declared (one DO block: ~800 ICU collations in tens of milliseconds): each
 * under its schema and name, by the source's provider, locale and determinism, else — a locale PGlite's ICU or libc
 * cannot open — the same name on the root locale (ICU), C (libc) or C (builtin), which its analysis treats alike: the
 * resolver reads what a collation means from the SOURCE's row of its name (src/duck/collation.ts), never this one. Only
 * where a name can be met: pg_catalog, public, a table's schema, and a synced column's collation's own schema.
 */
export function collationDdl(schema: PgSchema): string[] {
  const declared = declaredCollations(schema);
  if (declared.length === 0) return [];
  const out: string[] = [];
  for (const s of new Set(declared.map((c) => c.schema))) if (s !== "pg_catalog" && s !== "public") out.push(`CREATE SCHEMA IF NOT EXISTS ${ident(s)};`);
  // ONE INSERT of the rows, never a CREATE COLLATION each: a source lists about 1,600 (every ICU locale and every libc
  // one the OS has), and a CREATE each took the catalog's start past its deadline (about 18 ms each, measured; the
  // INSERT, 260 ms for 1,600). The catalog only ANALYSES under them: what a statement orders by is the synced data's, so
  // a locale PGlite has no data for is never opened. A name the catalog has already (`C`, `und-x-icu`) is the source's
  // too; the OIDs are past any the catalog makes, so none collides
  const rows = declared.map((c) => ({ schema: c.schema, name: c.name, provider: c.provider, collate: c.collate, locale: c.locale, deterministic: c.deterministic }));
  out.push(`INSERT INTO pg_catalog.pg_collation (oid, collname, collnamespace, collowner, collprovider, collisdeterministic, collencoding, collcollate, collctype, colllocale)
SELECT (greatest((SELECT max(oid)::bigint FROM pg_catalog.pg_collation), 3000000000) + row_number() OVER ())::oid, c.name, n.oid, 10, c.provider, c.deterministic,
  CASE WHEN c.provider = 'c' THEN 6 ELSE -1 END, CASE WHEN c.provider = 'c' THEN c."collate" END, CASE WHEN c.provider = 'c' THEN c."collate" END,
  CASE WHEN c.provider <> 'c' THEN coalesce(c.locale, c."collate") END
FROM json_to_recordset(${literal(JSON.stringify(rows))}) AS c(schema text, name text, provider "char", "collate" text, locale text, deterministic boolean)
JOIN pg_catalog.pg_namespace n ON n.nspname = c.schema
WHERE NOT EXISTS (SELECT FROM pg_catalog.pg_collation x WHERE x.collnamespace = n.oid AND x.collname = c.name AND x.collencoding IN (-1, 6));`);
  return out;
}

/**
 * The source's column defaults, one statement each, run after the schema's DDL by
 * `catalogDdl`'s caller one at a time: a default the catalog cannot create (a function or a sequence it does not have,
 * `uuid_generate_v4()` without its extension) is said in the log and leaves the column without one, never the start
 * refused. A serial's sequence is created and OWNED BY its column and an identity column is made one under its own
 * sequence's name, so `pg_get_serial_sequence` and `information_schema.columns` answer as the source's. A generated
 * column is declared as a plain one (its expression is no default, src/cli/preflight.ts).
 */
export function catalogDefaults(schema: PgSchema): string[] {
  const out: string[] = [];
  for (const table of schema.tables) for (const c of table.columns) {
    const column = `${qualified(table)} ALTER COLUMN ${ident(c.name)}`;
    if (c.identity !== undefined) {
      const named = c.sequence !== undefined ? ` (SEQUENCE NAME ${c.sequence})` : "";
      out.push(`ALTER TABLE ${column} ADD GENERATED ${c.identity === "a" ? "ALWAYS" : "BY DEFAULT"} AS IDENTITY${named};`);
    } else if (c.default !== undefined && c.sequence !== undefined) {
      // a serial's sequence is its column's integer type (CREATE SEQUENCE's default is bigint)
      const declared = c.spelled ?? PG_API_TYPE_SPELLING[c.type];
      const as = ["smallint", "integer", "bigint"].includes(declared) ? ` AS ${declared}` : "";
      // one statement: the sequence, the default reading it and its owner stand or fall together
      out.push(`CREATE SEQUENCE ${c.sequence}${as}; ALTER TABLE ${column} SET DEFAULT ${c.default}; ALTER SEQUENCE ${c.sequence} OWNED BY ${qualified(table)}.${ident(c.name)};`);
    } else if (c.default !== undefined) {
      out.push(`ALTER TABLE ${column} SET DEFAULT ${c.default};`);
    }
  }
  return out;
}

/**
 * The source's views, one statement each beside `catalogDefaults`'s: a view reading a table
 * Mason has not copied (or a function the catalog lacks) is said in the log and left out. Each definition qualifies
 * every name outside pg_catalog (src/cli/preflight.ts VIEWS_SQL), so it reads the same tables here; a view over a view
 * is created once the other is (the worker runs these in passes). Every role may SEE every view (`catalogRoles`: the
 * grant is in the view's own statement, since the view must exist first): reading one is held to the tables it reads.
 */
export function catalogViews(schema: PgSchema, roles: ReadonlyMap<string, RoleGrants> = new Map()): string[] {
  return (schema.views ?? []).map((v) => {
    const name = `${ident(v.schema)}.${ident(v.name)}`;
    const comment = v.description ? ` COMMENT ON VIEW ${name} IS ${literal(v.description)};` : "";
    // every role of the file may see a view; the catalog's role of a user held to nothing sees none (as a login with no
    // grant on Postgres)
    const granted = [...roles.keys()].filter((r) => r !== NO_ROLE_CATALOG).map((r) => ` GRANT USAGE ON SCHEMA ${ident(v.schema)} TO ${ident(r)}; GRANT SELECT ON ${name} TO ${ident(r)};`).join("");
    return `CREATE SCHEMA IF NOT EXISTS ${ident(v.schema)}; CREATE VIEW ${name} AS ${v.definition.replace(/;\s*$/, "")};${comment}${granted}`;
  });
}

/**
 * THE CATALOG'S ROLES MIRROR THE ROLES FILE (GitHub issue 30; src/cli/roles.ts, src/duck/grants.ts): one Postgres role
 * per Mason role, NOLOGIN, with `GRANT SELECT` on each table the role reads whole and `GRANT SELECT (columns)` on
 * each it reads in part, and USAGE on every schema the copied tables are in. A session with a role runs its catalog
 * statements under `SET ROLE` (`asRole`), so `information_schema.tables` / `.columns`, `has_table_privilege` and
 * `has_column_privilege` answer for the role as Postgres's own do — and `mason mcp`'s `tables` and `describe`, which
 * ask them, list a role what it may read. `pg_catalog` itself (pg_class, pg_attribute) does not filter by privilege
 * on Postgres either; it still lists every synced column, said in docs/POSTGRES-API.md. A table the role names that the
 * schema does not hold yet (added, not copied) is granted at the rebuild its copy brings; a column the copy lacks is
 * left out (the roles file was held to the copy already, src/cli/roles.ts). Rebuilt with the schema: the server
 * replaces the catalog when the roles move, as it does when the tables do. **`set_config` is revoked from PUBLIC
 * while roles exist** (the review of #35): the catalog's one connection is the superuser's with `SET ROLE` on top, so
 * inside one statement `set_config('role', 'none', false)` was a permitted RESET ROLE and the statement's later
 * targets ran as the superuser (`information_schema` listed every hidden column's name); revoked, a role's session is
 * refused it (42501 `permission denied for function set_config`) and the superuser keeps it. A role of `tables: all`
 * (stage 1b) is resolved to a whole-table grant on every copied table (src/cli/roles.ts resolveRoles), so it is written
 * here as per-table `GRANT SELECT`s, never `GRANT SELECT ON ALL TABLES IN SCHEMA`: the catalog is rebuilt from the
 * resolved grants whenever the copied tables move, so a table added later is granted at that rebuild. The file's
 * `default:` role is one of these roles: a user with no role of its own runs its catalog requests under it; under a
 * file with no default it runs them as `NO_ROLE_CATALOG` (src/duck/grants.ts catalogRolesOf), a role with no grant.
 */
export function catalogRoles(schema: PgSchema, roles: ReadonlyMap<string, RoleGrants>): string[] {
  const out: string[] = [];
  if (roles.size === 0) return out;
  out.push("REVOKE EXECUTE ON FUNCTION pg_catalog.set_config(text, text, boolean) FROM PUBLIC;");
  const schemas = [...new Set(schema.tables.map((t) => t.schema ?? "public"))];
  const byName = new Map(schema.tables.map((t) => [`${t.schema ?? "public"}.${t.name}`, t]));
  for (const r of roles.values()) {
    const role = ident(r.name);
    out.push(`CREATE ROLE ${role} NOLOGIN;`);
    for (const s of schemas) out.push(`GRANT USAGE ON SCHEMA ${ident(s)} TO ${role};`);
    for (const g of r.tables.values()) {
      const t = byName.get(g.table);
      if (t === undefined) continue;
      if (g.all) { out.push(`GRANT SELECT ON ${qualified(t)} TO ${role};`); continue; }
      const columns = g.columns.filter((c) => t.columns.some((x) => x.name === c));
      if (columns.length > 0) out.push(`GRANT SELECT (${columns.map(ident).join(", ")}) ON ${qualified(t)} TO ${role};`);
    }
  }
  return out;
}

/**
 * THE ROLES' ROW FILTERS AS THE CATALOG'S OWN ROW SECURITY (src/duck/row-filter.ts): every copied table some role filters
 * gets `ENABLE ROW LEVEL SECURITY` and one permissive SELECT policy per role that reads it — its `where:` with each
 * attribute read as `current_setting('mason.attr.<name>')::<type>` (a list `string_to_array(…, ',')::<type>`), the type
 * Postgres inferred for it (`filterTypes`, carried on the roles as `filterTypes`), each request carrying the session's
 * attributes as settings (`asSession`); a `through:` as `EXISTS (SELECT 1 FROM <parent> …)`, the parent's own policy
 * applying inside; `true` for a role that reads it unfiltered (row security with no policy hides every row). So
 * `pg_policies`, `relrowsecurity` and the catalog's own analysis see what Postgres would. The catalog holds no row: the
 * rows Mason answers are filtered on the copy (src/duck/plan.ts), never here. A filter whose types are not known (its
 * check failed: the roles' problem refuses every user held to them) gets no policy. Idempotent: each policy dropped first.
 */
export function catalogPolicies(schema: PgSchema, roles: ReadonlyMap<string, RoleGrants>): string[] {
  const filtered = new Set([...roles.values()].flatMap((g) => [...(g.filters?.keys() ?? [])]));
  const out: string[] = [];
  for (const t of schema.tables) {
    const name = `${t.schema ?? "public"}.${t.name}`;
    if (!filtered.has(name)) continue;
    out.push(`ALTER TABLE ${qualified(t)} ENABLE ROW LEVEL SECURITY`);
    for (const g of roles.values()) {
      if (!g.tables.has(name)) continue;
      const f = g.filters?.get(name);
      let using: string;
      if (f === undefined) using = "true";
      else if (f.through !== undefined) using = `EXISTS (SELECT 1 FROM ${tableSql(f.through.parent)} AS __mason_parent WHERE __mason_parent.${ident(f.through.parentColumn)} = ${qualified(t)}.${ident(f.through.column)})`;
      else {
        const types = g.filterTypes?.get(name);
        if (types === undefined || f.where === undefined) continue;
        const shapes = g.attributes ?? new Map();
        using = renderWhere(f.where.parts, (a) => {
          const read = `current_setting('mason.attr.${a}')`;
          return shapes.get(a) === "list" ? `string_to_array(${read}, ',')::${types.get(a) ?? "text[]"}` : `${read}::${types.get(a) ?? "text"}`;
        });
      }
      out.push(`DROP POLICY IF EXISTS ${ident(`mason_${g.name}`)} ON ${qualified(t)}`);
      out.push(`CREATE POLICY ${ident(`mason_${g.name}`)} ON ${qualified(t)} AS PERMISSIVE FOR SELECT TO ${ident(g.name)} USING (${using})`);
    }
  }
  return out;
}

/**
 * A SESSION'S CATALOG REQUEST AS ITS ROLE: `SET ROLE` before the request's frames and `RESET ROLE` after, in ONE
 * message — the catalog runs one request at a time (`PgCatalog`'s chain) and a message whole, so no other session's
 * request runs under this role, and none of this session's runs without it. A Sync is added before the RESET where
 * the request has none: after an error Postgres ignores every message until a Sync (ignore_till_sync), the RESET
 * included, and a role left set would be every session's.
 */
export function asRole(message: Uint8Array, role: string): Uint8Array {
  const own = Buffer.from(message.buffer, message.byteOffset, message.byteLength);
  const synced = splitFrames(own).some((f) => f.type === "S");
  const set = `SET ROLE ${ident(role)}`;
  return Buffer.concat([frame("Q", cstr(set)), own, ...(synced ? [] : [frame("S")]), frame("Q", cstr("RESET ROLE"))]);
}

/**
 * The reply to an `asRole` message, less the SET's and the RESET's own replies (each a CommandComplete and a
 * ReadyForQuery; the Sync added by `asRole` leaves its ReadyForQuery, which every caller drops). `setRoleRefused`: the
 * SET ROLE's ErrorResponse, when the catalog has no such role (its roles are a rebuild behind the file).
 */
export function unwrapRole(frames: ReadonlyArray<{ type: string; frame: Buffer }>): { frames: Array<{ type: string; frame: Buffer }>; setRoleRefused: Buffer | null } {
  const first = frames[0];
  if (first === undefined) return { frames: [], setRoleRefused: null };
  if (first.type === "E") return { frames: [], setRoleRefused: first.frame };
  // the SET's CommandComplete and ReadyForQuery first; the RESET's CommandComplete and ReadyForQuery last
  const inner = frames.slice(first.type === "C" && frames[1]?.type === "Z" ? 2 : 0);
  const n = inner.length;
  const end = n >= 2 && inner[n - 1]!.type === "Z" && inner[n - 2]!.type === "C" ? n - 2 : n;
  return { frames: inner.slice(0, end), setRoleRefused: null };
}

/** the prefix of the placeholders a session's request rides in (`asSession`): named anew by each process, so no name a
 *  tool writes is one of them — `current_setting('mason.session')` answered the carrier's JSON where Postgres (and
 *  `SHOW`, and the same beside a copied table) answers 42704 (a review finding of #46). A placeholder stays defined once
 *  SET, so the name, not a RESET, is what keeps it out of reach. */
const CARRIER = `mason_${randomBytes(8).toString("hex")}`;
/** the placeholder a session's settings ride in, for one request of its (`asSession`) */
export const SESSION_SETTINGS = `${CARRIER}.session`;

/**
 * WHAT A SESSION'S ANSWER IS MADE UNDER, AS ONE VALUE (the listener's `Session.sessionState`, built from its
 * `sessionSetting` alone, GitHub issue 253): its TimeZone, its search_path as the session SET it and its DateStyle.
 * The catalog Postgres is given it by ONE applier, `sessionSetSql` (every catalog request of a session through
 * `asSession`, the analysis and the parameters' read in src/duck/analyze.ts, the lookups of src/duck/views.ts and
 * src/duck/row-filter.ts); DuckDB by src/duck/store.ts `SessionSetup.settle`.
 */
export interface SessionState { timeZone: string; searchPath: string; dateStyle: string }

/** the catalog's own state, which its start sets and every request of a session leaves it in: UTC, `public` first (Mason's
 *  own reads that name no schema find its overrides), ISO with month-day-year */
export const CATALOG_BASE: SessionState = { timeZone: "UTC", searchPath: "public, pg_catalog", dateStyle: "ISO, MDY" };

/**
 * A search_path as SET writes it, read as Postgres's `SplitIdentifierString` reads the parameter's text: a list split at
 * the commas outside double quotes, an unquoted name folded to lower case, a quoted one as written (`"$user"` kept); an
 * empty list is `''`. Every name is written quoted, so no text of a session's reaches the SQL but as an identifier.
 */
export function searchPathSql(path: string): string {
  const names: string[] = [];
  let i = 0;
  while (i < path.length) {
    while (i < path.length && /[\s,]/.test(path[i]!)) i++;
    if (i >= path.length) break;
    let name = "";
    if (path[i] === '"') {
      i++;
      while (i < path.length) {
        if (path[i] === '"') { if (path[i + 1] === '"') { name += '"'; i += 2; continue; } i++; break; }
        name += path[i++];
      }
    } else {
      while (i < path.length && path[i] !== ",") name += path[i++];
      name = name.trim().toLowerCase();
    }
    while (i < path.length && path[i] !== ",") i++;
    names.push(name);
  }
  return names.length === 0 ? "''" : names.map((n) => `"${n.replaceAll('"', '""')}"`).join(", ");
}

/** THE CATALOG'S ONE APPLIER of a session's state: its SETs, three statements (`local`: for the transaction they run
 *  in, as a lookup of Mason's sets them inside one batch) */
export function sessionSetSql(state: SessionState, local = false): string {
  const set = local ? "SET LOCAL" : "SET";
  return `${set} search_path = ${searchPathSql(state.searchPath)}; ${set} TimeZone = ${quoteLiteral(state.timeZone)}; ${set} DateStyle = ${quoteLiteral(state.dateStyle)}`;
}
/** the catalog's base set back (`CATALOG_BASE`), after a request that applied a session's state */
export const CATALOG_BASE_SQL = sessionSetSql(CATALOG_BASE);
/** how many CommandCompletes `sessionSetSql` answers: one a SET */
const SESSION_SETS = 3;

/**
 * LATEST(x ORDER BY k…), THE AGGREGATE MASON ADDS: the x of the row its ORDER BY sorts last, by Postgres's sort rules.
 * Declared in the catalog so that Postgres's analysis types and names it (an AGGREF of its argument's type), and by the
 * oracle's real Postgres from this ONE definition, so the two compare like with like. Its transition keeps the latest
 * row's value, a NULL included (not STRICT); over no rows it is NULL. In pg_catalog, so no search_path hides it. The
 * engine never runs this: src/duck/rewrite.ts `latest` rewrites it, and refuses it without an ORDER BY (`latest-order`).
 */
export const LATEST_SQL: readonly string[] = [
  "CREATE OR REPLACE FUNCTION pg_catalog.mason_latest_step(anyelement, anyelement) RETURNS anyelement LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$ SELECT $2 $$",
  "CREATE OR REPLACE AGGREGATE pg_catalog.latest(anyelement) (SFUNC = pg_catalog.mason_latest_step, STYPE = anyelement)",
];

/**
 * THE CATALOG'S `current_setting(name[, missing_ok])` IS THE SESSION'S (GitHub issue 40: after `SET TimeZone` it answered
 * the catalog's UTC, where `SHOW TimeZone` answered the session's): the value the session holds under that name, from
 * the request's `SESSION_SETTINGS` (`asSession`: every parameter the listener's `sessionSetting` answers), else
 * Postgres's own (`block_size`; its 42704, or NULL under missing_ok, for a name nobody knows). The `version()`
 * override's way: search_path lists pg_catalog after public, so a statement reading no table and calling it is
 * forwarded as ever; one that writes `pg_catalog.current_setting` is spliced to this one (server.ts
 * userSpliced: Postgres's built-in runs its C function by OID, so its catalog row cannot be replaced). Plain
 * SQL (plpgsql would load its library, and SHOW ALL list its `plpgsql.*`); STRICT, as Postgres's.
 */
export function currentSettingSql(): string[] {
  const held = `nullif(pg_catalog.current_setting('${SESSION_SETTINGS}', true), '')::jsonb ->> lower($1)`;
  return [
    `CREATE OR REPLACE FUNCTION public.current_setting(text) RETURNS text LANGUAGE sql STABLE STRICT AS $$ SELECT coalesce(${held}, pg_catalog.current_setting($1)) $$`,
    `CREATE OR REPLACE FUNCTION public.current_setting(text, boolean) RETURNS text LANGUAGE sql STABLE STRICT AS $$ SELECT coalesce(${held}, pg_catalog.current_setting($1, $2)) $$`,
  ];
}

/**
 * A SESSION'S CATALOG REQUEST UNDER ITS STATE AND WITH ITS SETTINGS, IN A TRANSACTION OF ITS OWN: `BEGIN`, the session's
 * TimeZone, search_path and DateStyle (`sessionSetSql`) and `SET <SESSION_SETTINGS> = '<its settings as JSON>'` before
 * the request's frames; `ROLLBACK` and the catalog's base (`CATALOG_BASE`) set back after, in ONE message, as `asRole`
 * wraps a role (around it, when the session has one) — the catalog runs one request at a time and a message whole, so
 * no other session's request reads these, and none of this session's runs without them. A Sync is added before the
 * restore where the request has none (ignore_till_sync: a setting left set would be every session's). The `BEGIN`'s
 * message is run at the session's transaction instant (`PgCatalog.run`'s `at`, catalog-worker.ts `pinnedClock`), so
 * the transaction it begins starts at that instant and every reader of the transaction's start in the request —
 * now(), the clock keywords, a relative word however it reaches a date or time — reads the session's (GitHub issue
 * 253, review r3 of PR 333). The ROLLBACK undoes anything the request set, whether it succeeded or failed.
 * `state` and `settings` are the listener's (`sessionState`, `sessionSetting`), never read here. The search_path is the
 * session's as written, pg_catalog first unless it lists it, as on Postgres: the overrides of `version()` and
 * `current_setting` are reached by the splice of every call of them (server.ts userSpliced), never by
 * the order of the path.
 */
export function asSession(message: Uint8Array, state: SessionState, settings: ReadonlyMap<string, string>): Uint8Array {
  const own = Buffer.from(message.buffer, message.byteOffset, message.byteLength);
  const frames = splitFrames(own);
  const synced = frames.some((f) => f.type === "S") || frames.at(-1)?.type === "Q";
  const json = JSON.stringify(Object.fromEntries(settings));
  const before = `BEGIN; ${sessionSetSql(state)}; SET ${SESSION_SETTINGS} = ${quoteLiteral(json)}`;
  const after = `ROLLBACK; RESET ${SESSION_SETTINGS}; ${CATALOG_BASE_SQL}`;
  return Buffer.concat([frame("Q", cstr(before)), own, ...(synced ? [] : [frame("S")]), frame("Q", cstr(after))]);
}

/** The reply to an `asSession` message, less the applier's and the restore's own replies (a CommandComplete a SET and a
 *  ReadyForQuery, first and last). A SET the catalog refused is a Mason bug, said. */
export function unwrapSession(frames: ReadonlyArray<{ type: string; frame: Buffer }>): Array<{ type: string; frame: Buffer }> {
  const sets = SESSION_SETS + 2;
  const run = (from: number): boolean => frames.slice(from, from + sets).every((f) => f.type === "C") && frames[from + sets]?.type === "Z";
  const n = frames.length;
  if (n < 2 * (sets + 1) || !run(0) || !run(n - sets - 1)) {
    throw new Error(`the catalog Postgres did not take the session's settings around a request (${frames.map((f) => f.type).join(", ")}): report it`);
  }
  return frames.slice(sets + 1, n - sets - 1);
}

export interface PgCatalogOptions {
  /** how long without a call before the instance is stopped; default ten minutes */
  idleMs?: number;
  /** where a line about a start, a stop or a failed close goes; default stderr */
  log?: (line: string) => void;
  /** statements run after the schema's DDL at every start (the server's `version()` override and its search_path) */
  setup?: string[];
  /** a call's deadline, the start included; past it the instance is discarded. Default DEFAULT_STATEMENT_MS */
  statementMs?: number;
  /** log the whole statement of a default or view left out (`MASON_PG_TRACE=1`, the server's `trace`) */
  trace?: boolean;
  /** the roles the catalog makes (`catalogRoles`), by name; none by default */
  roles?: ReadonlyMap<string, RoleGrants>;
}

/**
 * WHAT A LEFT-OUT DEFAULT OR VIEW IS SAID AS, in one line (the test server's log printed every left-out source
 * view's whole definition at each start of the instance — 7 multi-line entries per start, most of a 190 KB log, their
 * continuation lines without a timestamp, and the views' own columns matched a grep for "error"): the object named,
 * and the reason in the reader's words — a view reading a relation Mason has not copied says so. The statement itself
 * is the trace's (`PgCatalogOptions.trace`).
 */
export function leftOutLine(r: { statement: string; message: string }): string {
  const view = /CREATE VIEW ("(?:[^"]|"")+")\.("(?:[^"]|"")+") AS /.exec(r.statement);
  const unquote = (s: string): string => s.slice(1, -1).replaceAll('""', '"');
  if (view === null) return `catalog: a source default left out (${r.message}): ${r.statement}`;
  const missing = /^relation "([^"]+)" does not exist$/.exec(r.message)?.[1];
  const name = `${unquote(view[1]!)}.${unquote(view[2]!)}`;
  return missing !== undefined ? `catalog: view ${name} left out: it reads ${missing}, which is not synced` : `catalog: view ${name} left out (${r.message})`;
}

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));

type Reply = { id: number; ok: true; bytes?: Uint8Array; rows?: Record<string, unknown>[]; refused?: Array<{ statement: string; message: string }>;
  /** a start's tables whose DDL the catalog refused (catalog-worker.ts): it is rolled back, the instance kept booted */
  leftOut?: Array<{ table: string; at: number; reason: string }> } | { id: number; ok: false; message: string; at?: number; reason?: string };

/** the schema without the tables `keys` names (`tableKey`): a join to one of them is a comment again (`isForeignKey`) */
function withoutTables(schema: PgSchema, keys: ReadonlySet<string>): PgSchema {
  return { ...schema, tables: schema.tables.filter((t) => !keys.has(tableKey(t))) };
}

/** a column's type as the catalog's DDL declares it, for a column whose type is the catalog's own (no enum, no made type) */
const ownTypeOf = (c: PgTable["columns"][number]): string | null => c.made !== undefined || c.enumLabels !== undefined ? null : c.spelled ?? PG_API_TYPE_SPELLING[c.type];

/**
 * WHY A TABLE IS LEFT OUT OF THE CATALOG, in the words of a person who reads `mason status` (issue 1197). The usual case
 * is a type newer than the catalog's Postgres (`oid8` on Postgres 19): the columns of a type the catalog lacks are
 * named, with how to leave them out. Otherwise the catalog's own words are given. The engine is never named.
 */
export function leftOutReason(table: PgTable, reason: string, missing: ReadonlySet<string>): string {
  const columns = table.columns.filter((c) => { const t = ownTypeOf(c); return t !== null && missing.has(t); });
  if (columns.length === 0) return `its definition was refused (${reason})`;
  const names = columns.map((c) => c.name);
  const types = [...new Set(columns.map((c) => ownTypeOf(c)!))];
  return columns.length === 1
    ? `its column ${names[0]} has a type Mason cannot serve yet (${types.join(", ")}). Leave the column out with exclude: [${names[0]}] on its entry in the sources file`
    : `its columns ${names.join(", ")} have types Mason cannot serve yet (${types.join(", ")}). Leave them out with exclude: [${names.join(", ")}] on its entry in the sources file`;
}

/**
 * THE CATALOG'S OWN FACTS (`catalogVerdict`), as `FACTS_SQL` reads them from an instance with no DDL of Mason's: the
 * types of pg_catalog a column can have, those a primary key or unique index takes, those that take a collation (each as
 * format_type spells it), and the collations (`collationKey`). They are its Postgres build's, the same at every start,
 * so they ship with Mason (catalog-facts.ts): no check starts the catalog to read them. tests/postgres-api/catalog.test.ts
 * holds that file to `FACTS_SQL`'s answer, so a catalog that answers otherwise (a new PGlite) fails until it is written
 * again (`UPDATE_FIXTURE=1`).
 */
export interface CatalogFacts {
  types: ReadonlySet<string>;
  btree: ReadonlySet<string>;
  collatable: ReadonlySet<string>;
  collations: ReadonlySet<string>;
}

/**
 * The facts' query, each row a fact (`k`) and its value (`v`):
 * - `type`: every type of pg_catalog a column can have (no pseudo-type);
 * - `btree`: those a primary key or unique index takes, as GetDefaultOpClass picks a default btree operator class:
 *   exactly one of the type's own, else of those it is binary coercible to, exactly one of its category's preferred
 *   type, else exactly one (`character varying` takes text's, its preferred, over `character`'s). Base types only, never
 *   an array, composite, range or enum, which a polymorphic class (array_ops, record_ops …) takes too;
 * - `collatable`: those that take a collation;
 * - `collation`: every collation usable under UTF8, as `[schema, name]`.
 */
export const FACTS_SQL = `SELECT 'type' AS k, pg_catalog.format_type(t.oid, NULL) AS v FROM pg_catalog.pg_type t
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

/** the facts as `FACTS_SQL` answers them, each list sorted: catalog-facts.ts is this, written */
export type CatalogFactLists = { type: readonly string[]; btree: readonly string[]; collatable: readonly string[]; collation: readonly string[] };

/** `FACTS_SQL`'s rows as lists */
export function catalogFactLists(rows: ReadonlyArray<{ k: string; v: string }>): CatalogFactLists {
  const of = (k: string): string[] => rows.filter((r) => r.k === k).map((r) => r.v).sort();
  return { type: of("type"), btree: of("btree"), collatable: of("collatable"), collation: of("collation") };
}

const collationKey = (schema: string, name: string): string => JSON.stringify([schema, name]);

/** the facts from their lists */
export function catalogFacts(lists: CatalogFactLists): CatalogFacts {
  return { types: new Set(lists.type), btree: new Set(lists.btree), collatable: new Set(lists.collatable),
    collations: new Set(lists.collation.map((v) => { const [s, n] = JSON.parse(v) as [string, string]; return collationKey(s, n); })) };
}

/** this Mason's catalog's facts (catalog-facts.ts) */
const SHIPPED_FACTS = catalogFacts(CATALOG_FACTS);

/** a typmod the catalog takes, by the type's own spelling (format_type's, its array's `[]` left off): Postgres's limits */
const TYPMODS: Readonly<Record<string, (a: number, b: number | undefined) => boolean>> = (() => {
  const length = (max: number) => (n: number, s: number | undefined): boolean => s === undefined && n >= 1 && n <= max;
  const precision = (n: number, s: number | undefined): boolean => s === undefined && n >= 0 && n <= 6;
  return {
    "character varying": length(10_485_760), "character": length(10_485_760), "bit": length(83_886_080), "bit varying": length(83_886_080),
    "numeric": (p, s) => p >= 1 && p <= 1000 && (s === undefined || (s >= -1000 && s <= 1000)),
    "timestamp without time zone": precision, "timestamp with time zone": precision, "time without time zone": precision,
    "time with time zone": precision, "interval": precision,
  };
})();

/** a column's type with its typmod taken off (`character varying(20)[]` → `character varying[]`), or null when the
 *  typmod is not one `TYPMODS` knows the catalog takes */
function withoutTypmod(text: string): string | null {
  const m = /^([^(]*)\((\d+)(?:,(-?\d+))?\)([^(]*)$/.exec(text);
  if (m === null) return text.includes("(") ? null : text;
  const out = `${m[1]}${m[4]}`;
  const takes = TYPMODS[out.replace(/\[\]$/, "")];
  return takes !== undefined && takes(Number(m[2]), m[3] === undefined ? undefined : Number(m[3])) ? out : null;
}

const utf8Bytes = (s: string): number => Buffer.byteLength(s, "utf8");

/**
 * WHICH TABLES OF A SCHEMA THE CATALOG LEAVES OUT, DECIDED WITHOUT STARTING IT (issue 1206: a start each time the tables
 * changed, ~2 s, and N + 1 of them for N tables refused, added 24 s to adding 10 tables). The answer `PgCatalog.probe`
 * gives, from the catalog's own facts (`CatalogFacts`) and the types it said it lacks (`missing`, its `to_regtype` of a
 * table it refused), or null when they cannot tell, and the catalog is started to ask it. FAIL CLOSED: a table is
 * decided held only where its rules prove what a start would do, and decided left out only when a column's type is one
 * the catalog said it lacks. Anything they do not cover is null: a type or a typmod the catalog does not know, an
 * extension's type its DDL may not create, a key or a foreign key that a collation decides, a key no btree operator class
 * takes, a name Postgres reserves, cuts or gives its own objects. Its rules follow `catalogDdlOwned`'s statements, and
 * tests/postgres-api/catalog.test.ts holds each decision of some 200 shapes to the catalog's own answer (the review of
 * PR 1221 found 24 where the first rules said held and a start refused).
 */
export function catalogVerdict(schema: PgSchema, facts: CatalogFacts, missing: ReadonlySet<string>): ReadonlyMap<string, string> | null {
  // the types the DDL declares itself (an enum, a type a database made), by spelling: one kind a spelling, one spelling a
  // name, and never a name one of the catalog's types has, citext's, or `cstring` and `text`, which the DDL writes bare
  const spellings = new Map<string, "enum" | "made">();
  for (const t of schema.tables) for (const c of t.columns) {
    if (c.made === undefined && c.enumLabels === undefined) continue;
    if (c.spelled === undefined) return null;
    const base = c.made !== undefined ? madeTypeName(c.spelled) : c.spelled.replace(/\[\]$/, "");
    const kind = c.made !== undefined ? "made" : "enum";
    if ((spellings.get(base) ?? kind) !== kind) return null;
    spellings.set(base, kind);
  }
  const declared = new Set([...spellings.keys()].map((s) => typeNameParts(s).name));
  if (declared.size !== spellings.size) return null;
  for (const n of declared) {
    if (!nameOk(n) || n.startsWith("_") || facts.types.has(n) || facts.types.has(`"${n}"`) || ["cstring", "text", "citext"].includes(n)) return null;
  }
  // citext's array is the catalog's only where its DDL makes the extension: for a column of citext itself
  const citextIn = (s: PgSchema): boolean => s.tables.some((t) => t.columns.some((c) => c.made === undefined && c.enumLabels === undefined && c.spelled === "citext"));
  const knownIn = (s: PgSchema) => (text: string): boolean => {
    const p = withoutTypmod(text);
    return p !== null && (facts.types.has(p) || p === "citext" || (p === "citext[]" && citextIn(s)));
  };
  // LEFT OUT: a column of a type the catalog said it lacks, and no other column of a type it does not know (whose name
  // the reason would leave unsaid)
  const left = new Map<string, string>();
  const knownAll = knownIn(schema);
  for (const t of schema.tables) {
    const own = t.columns.flatMap((c) => ownTypeOf(c) ?? []);
    if (!own.some((x) => missing.has(x))) continue;
    if (!own.every((x) => missing.has(x) || knownAll(x)) || own.some((x) => missing.has(x) && declared.has(typeNameParts(x.replace(/\[\]$/, "")).name))) return null;
    left.set(tableKey(t), leftOutReason(t, "", missing));
  }
  const kept = withoutTables(schema, new Set(left.keys()));
  const known = knownIn(kept);
  return covered(kept) && kept.tables.every((t) => holds(kept, t, facts, declared, known)) ? left : null;
}

/** a name Postgres keeps as it is written: one byte at least, at most 63 (NAMEDATALEN; a longer one is cut, and two
 *  names cut alike are one), and no NUL, which no message can carry */
const nameOk = (name: string): boolean => name.length > 0 && utf8Bytes(name) <= 63 && !name.includes("\u0000");

/** the columns every table has, whose names a column may not take */
const SYSTEM_COLUMNS: ReadonlySet<string> = new Set(["tableoid", "xmin", "cmin", "xmax", "cmax", "ctid"]);

/** a schema the DDL may not make, or make anything in: Postgres's own */
const reservedSchema = (s: string | null): boolean => s !== null && (s.replace(/^"|"$/g, "").startsWith("pg_") || s.replace(/^"|"$/g, "") === "information_schema");

/** the statements `catalogVerdict`'s rules know, by their form: any other `catalogDdlOwned` makes is a start's to judge */
const STATEMENT_FORMS: readonly RegExp[] = [
  /^CREATE EXTENSION IF NOT EXISTS citext;$/, /^CREATE SCHEMA IF NOT EXISTS ("(?:[^"]|"")+"|[a-z_][a-z0-9_$]*);$/, /^INSERT INTO pg_catalog\.pg_collation /,
  /^CREATE TYPE \S+ AS ENUM \(/, /^CREATE TYPE \S+;$/, /^CREATE FUNCTION pg_catalog\.(row_)?mason_held_in\d+\(cstring\) RETURNS \S+ LANGUAGE internal IMMUTABLE STRICT AS 'textin';$/,
  /^CREATE FUNCTION pg_catalog\.mason_held_out\d+\(\S+\) RETURNS cstring LANGUAGE internal IMMUTABLE STRICT AS 'textout';$/,
  /^CREATE TYPE \S+ \(INPUT = pg_catalog\.(row_)?mason_held_in\d+, OUTPUT = pg_catalog\.mason_held_out\d+, LIKE = text\);$/,
  /^CREATE TABLE /, /^ALTER TABLE \S+ ADD CONSTRAINT \S+ UNIQUE /, /^CREATE UNIQUE INDEX \S+ ON \S+ \(/, /^ALTER TABLE \S+ ADD CONSTRAINT \S+ FOREIGN KEY \(/,
  /^COMMENT ON (TABLE|COLUMN) \S+ IS '/,
];

/**
 * Whether every statement `catalogDdlOwned` makes for the schema is of a form `holds`' rules cover: each of a known
 * kind (`STATEMENT_FORMS`), and each line of a CREATE TABLE a column as those rules read it (its name, its type, a
 * COLLATE, NOT NULL) or the primary key. A statement or a clause added to the DDL is then a start's to judge until its
 * rule is written: never decided held by rules that never read it.
 */
function covered(schema: PgSchema): boolean {
  const byKey = new Map(schema.tables.map((t) => [tableKey(t), t]));
  return catalogDdlOwned(schema).every(({ statement, tables }) => {
    if (!STATEMENT_FORMS.some((f) => f.test(statement))) return false;
    if (!statement.startsWith("CREATE TABLE ")) return true;
    const t = byKey.get(tables[0] ?? "");
    const body = /^CREATE TABLE \S+ \(\n {2}([\s\S]*)\n\);$/.exec(statement)?.[1];
    if (t === undefined || tables.length !== 1 || body === undefined) return false;
    const lines = body.split(",\n  ");
    const columns = t.columns.map((c) => `${ident(c.name)} ${c.made !== undefined ? `${madeTypeName(c.spelled!)}${c.spelled!.endsWith("[]") ? "[]" : ""}` : c.spelled ?? PG_API_TYPE_SPELLING[c.type]}` +
      `${c.collation !== undefined ? ` COLLATE ${ident(c.collation.schema)}.${ident(c.collation.name)}` : ""}${c.notNull === true ? " NOT NULL" : ""}`);
    const key = t.primaryKey.length > 0 ? [`PRIMARY KEY (${t.primaryKey.map(ident).join(", ")})`] : [];
    return lines.length === columns.length + key.length && lines.every((l, i) => l === [...columns, ...key][i]);
  });
}

/** whether every statement `catalogDdlOwned` makes for `t` is one the catalog takes, by rules that prove it
 *  (`catalogVerdict`); false is a start's to judge */
function holds(schema: PgSchema, t: PgTable, facts: CatalogFacts, declared: ReadonlySet<string>, known: (text: string) => boolean): boolean {
  const schemaOf = (x: Pick<PgTable, "schema">): string => x.schema ?? "public";
  const here = schema.tables.filter((x) => schemaOf(x) === schemaOf(t));
  // NAMES: each one Postgres keeps as written (no NUL anywhere: a comment's or a label's neither); a schema Postgres
  // reserves; a table whose row type an enum, a made type or citext takes; a relation's name the catalog's own primary
  // key index may take (`<table>_pkey`), or one name for two relations of a schema; a constraint's name one of its own
  // may take (`<table>_<column>_fkey`, and Postgres 18's `<table>_<column>_not_null`)
  if (JSON.stringify(t).includes("\\u0000") || !nameOk(schemaOf(t)) || !nameOk(t.name)) return false;
  if (reservedSchema(schemaOf(t)) || declared.has(t.name) || ["citext", "_citext"].includes(t.name)) return false;
  const relations = here.flatMap((x) => [x.name, ...(x.uniqueKeys ?? []).map((u) => u.name)]);
  if (new Set(relations).size !== relations.length || relations.some((n) => !nameOk(n) || /_pkey\d*$/.test(n))) return false;
  if ((t.uniqueKeys ?? []).some((u) => /_(fkey|not_null)\d*$/.test(u.name))) return false;
  // a schema the DDL makes for a type it declares, or for a column's collation
  if (t.columns.some((c) => (c.made !== undefined || c.enumLabels !== undefined) && reservedSchema(typeNameParts(c.spelled ?? "").schema))) return false;
  if (t.columns.some((c) => c.collation !== undefined && (!nameOk(c.collation.schema) || !nameOk(c.collation.name) || (c.collation.schema !== "pg_catalog" && reservedSchema(c.collation.schema))))) return false;
  // COLUMNS: one name each, none a system column's, no more than Postgres takes, each of a type the catalog has or the
  // DDL declares
  const names = t.columns.map((c) => c.name);
  if (new Set(names).size !== names.length || names.length > 1600 || names.some((n) => !nameOk(n) || SYSTEM_COLUMNS.has(n))) return false;
  const collations = new Set(declaredCollations(schema).map((c) => collationKey(c.schema, c.name)));
  for (const c of t.columns) {
    if (c.made !== undefined) { if (c.collation !== undefined || c.spelled === undefined) return false; continue; }
    if (c.enumLabels !== undefined) {
      if (c.collation !== undefined || c.spelled === undefined || new Set(c.enumLabels).size !== c.enumLabels.length || c.enumLabels.some((l) => utf8Bytes(l) < 1 || utf8Bytes(l) > 63)) return false;
      continue;
    }
    const type = ownTypeOf(c)!;
    if (!known(type)) return false;
    if (c.collation !== undefined) {
      const plain = withoutTypmod(type)!;
      if (!(facts.collatable.has(plain) || plain === "citext" || plain === "citext[]")) return false;
      const key = collationKey(c.collation.schema, c.collation.name);
      if (!facts.collations.has(key) && !collations.has(key)) return false;
    }
  }
  // KEYS: each column of the table once, 32 at most (an index's), none under a collation of its own (whose locale an index
  // opens, and whose determinism a foreign key must share), each of a type a default btree operator class takes (an
  // enum's, citext's, or one of the catalog's own); the same type on both sides of a foreign key
  const byName = new Map(t.columns.map((c) => [c.name, c]));
  const keyType = (table: PgTable, name: string): string | null => {
    const c = table.columns.find((x) => x.name === name);
    if (c === undefined || c.made !== undefined || c.collation !== undefined) return null;
    if (c.enumLabels !== undefined) return c.spelled !== undefined && !c.spelled.endsWith("[]") ? c.spelled : null;
    const plain = withoutTypmod(ownTypeOf(c)!);
    if (plain === null || !(facts.btree.has(plain) || plain === "citext")) return null;
    // its typmod off (character varying(20) and character varying(40) are one type to an equality)
    return plain;
  };
  const keyOk = (columns: readonly string[]): boolean => columns.length >= 1 && columns.length <= 32 && new Set(columns).size === columns.length && columns.every((k) => keyType(t, k) !== null);
  if (t.primaryKey.length > 0 && !keyOk(t.primaryKey)) return false;
  if (!(t.uniqueKeys ?? []).every((u) => keyOk(u.columns))) return false;
  for (const join of t.joins) {
    if (!isForeignKey(schema, t, join) || !byName.has(join.on[0])) continue;
    const target = joinTarget(schema, join.table)!;
    const from = keyType(t, join.on[0]), to = keyType(target, join.on[1]);
    if (from === null || from !== to || utf8Bytes(`${t.name}_${join.on[0]}_fkey`) > 63) return false;
    if ((target.uniqueKeys ?? []).some((u) => u.nullsNotDistinct === true && u.columns.length === 1 && u.columns[0] === join.on[1])) return false;
  }
  return true;
}

/** One worker thread holding one PGlite: requests one at a time (PgCatalog's chain), each with a deadline. */
class CatalogWorker {
  readonly #worker: Worker;
  #pending: { id: number; resolve: (r: Reply) => void; reject: (e: Error) => void; timer: NodeJS.Timeout } | null = null;
  #dead: Error | null = null;
  #next = 1;

  constructor() {
    const file = new URL("./catalog-worker.ts", import.meta.url);
    // `execArgv: []`: the worker must not inherit this process's Node flags (src/api/postgres/parser.ts says why)
    this.#worker = new Worker(runnable(fileURLToPath(file)), { execArgv: [], argv: [] });
    this.#worker.unref();
    this.#worker.on("message", (reply: Reply) => {
      const p = this.#pending;
      if (p === null || p.id !== reply.id) return;   // a reply past its deadline: its worker is being terminated
      this.#pending = null;
      clearTimeout(p.timer);
      p.resolve(reply);
    });
    this.#worker.on("error", (e) => this.#die(new Error(`the catalog's worker failed: ${e.message}`)));
    this.#worker.on("exit", (code) => this.#die(new Error(`the catalog's worker exited with code ${code}`)));
  }

  get alive(): boolean { return this.#dead === null; }

  #die(e: Error): void {
    if (this.#dead !== null) return;
    this.#dead = e;
    const p = this.#pending;
    this.#pending = null;
    if (p !== null) { clearTimeout(p.timer); p.reject(e); }
  }

  /** one request; past `ms` the worker is terminated and the request rejects naming the deadline */
  request(message: Record<string, unknown>, ms: number, what: string, transfer: ArrayBuffer[] = []): Promise<Reply> {
    if (this.#dead !== null) return Promise.reject(this.#dead);
    if (this.#pending !== null) return Promise.reject(new Error("the catalog's worker is busy: PgCatalog serialises its calls"));
    return new Promise((resolve, reject) => {
      const id = this.#next++;
      const timer = setTimeout(() => {
        // the message reaches the client on the wire and the request log: Mason's words, never the catalog's engine's name
        this.#die(new Error(`the catalog did not answer ${what} within ${ms / 1000} s, so Mason started it again (the next statement is answered as usual; MASON_PG_CATALOG_TIMEOUT_MS raises the deadline)`));
        void this.#worker.terminate();
      }, ms);
      timer.unref();
      this.#pending = { id, resolve, reject, timer };
      this.#worker.postMessage({ ...message, id }, transfer);
    });
  }

  async terminate(): Promise<void> {
    this.#die(new Error("the catalog was stopped"));
    await this.#worker.terminate();
  }
}

export class PgCatalog {
  #schema: PgSchema;
  #roles: ReadonlyMap<string, RoleGrants>;
  readonly #idleMs: number;
  readonly #statementMs: number;
  readonly #log: (line: string) => void;
  readonly #setup: string[];
  readonly #trace: boolean;
  /** the left-out lines said for this schema (`leftOutLine`): each once, not at every start of the instance; cleared
   *  with the schema (`replace`), so a change is said again */
  #said = new Set<string>();
  #db: CatalogWorker | null = null;
  /** the one queue every call runs on; always resolved, so a failed call never blocks the next (its rejection is the caller's) */
  #chain: Promise<void> = Promise.resolve();
  #idleTimer: NodeJS.Timeout | null = null;
  #lastUsed = 0;
  /** the roles' row security policies (`catalogPolicies`), written once the listener checked the filters: run on the
   *  instance up now and at every start after, until the schema or the roles are replaced */
  #policies: string[] = [];
  /** the tables the last start left out, and why (`#leaveOut`) */
  #leftOut: ReadonlyMap<string, string> = new Map();
  /** the types the catalog said it lacks (`#leaveOut`): with its own facts (`SHIPPED_FACTS`), what `probe` decides by
   *  without a start (`catalogVerdict`, issue 1206) */
  readonly #missing = new Set<string>();
  /** each table's left-out line as last said, by `tableKey`: said again only when its reason changes, or once it was held between */
  readonly #told = new Map<string, string>();

  constructor(schema: PgSchema, opts: PgCatalogOptions = {}) {
    this.#schema = schema;
    this.#roles = opts.roles ?? new Map();
    this.#idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    this.#statementMs = opts.statementMs ?? DEFAULT_STATEMENT_MS;
    this.#log = opts.log ?? ((line) => console.error(line));
    this.#setup = opts.setup ?? [];
    this.#trace = opts.trace === true;
  }

  /** whether an instance is running (started and its DDL applied) */
  get started(): boolean {
    return this.#db !== null && this.#db.alive;
  }

  /** Runs raw frontend protocol bytes — one message or several (Parse, Bind, Describe, Execute, Sync in one buffer
   *  works) — and returns the backend's raw reply, starting the instance when needed. `at`: the instant the first
   *  message runs at, the start of the transaction it begins (`asSession`; catalog-worker.ts `pinnedClock`), in
   *  MICROSECONDS since the epoch as Postgres's (src/lib/instant.ts), which the catalog reads back exactly. */
  run(message: Uint8Array, at?: number): Promise<Uint8Array> {
    return this.#enqueue(async () => {
      const db = await this.#ensureStarted();
      const copy = new Uint8Array(message);
      const reply = await this.#ask(db, { op: "raw", bytes: copy, ...(at !== undefined ? { at } : {}) }, "a statement", [copy.buffer]);
      this.#touch();
      return reply.bytes ?? new Uint8Array(0);
    });
  }

  /** The server's own catalog lookups and the tests: a statement through PGlite's API, its rows as objects. */
  query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    return this.#enqueue(async () => {
      const db = await this.#ensureStarted();
      const reply = await this.#ask(db, { op: "query", sql }, "a query");
      this.#touch();
      return { rows: reply.rows ?? [] };
    });
  }

  /** Stops the instance if one is running; the idle timer calls this. Resolves once it is gone. */
  stop(): Promise<void> {
    return this.#enqueue(() => this.#close("stopped"));
  }

  /** Swaps in a new schema (after an apply), and the roles with it (the roles file moved): the running instance is
   *  stopped and the next `run` starts with the new DDL. Resolves once the old instance is gone; a caller need not wait for it. */
  replace(schema: PgSchema, roles: ReadonlyMap<string, RoleGrants> = this.#roles): Promise<void> {
    this.#schema = schema;
    this.#roles = roles;
    this.#policies = [];
    this.#leftOut = new Map();
    this.#said.clear();
    return this.#enqueue(() => this.#close("replaced"));
  }

  /**
   * THE ROLES' ROW SECURITY POLICIES (`catalogPolicies`), written now (the instance started where needed) and at every
   * start after, until the next `replace`. A statement the catalog refuses is said, never fatal: the rows are the copy's.
   */
  policies(ddl: string[]): Promise<void> {
    return this.#enqueue(async () => {
      this.#policies = ddl;
      if (ddl.length === 0) return;
      const db = await this.#ensureStarted();
      for (const sql of ddl) {
        try { await this.#ask(db, { op: "query", sql }, "a row security policy"); }
        catch (e) { this.#log(`catalog: a row security policy left out (${errorMessage(e)}): ${sql}`); }
      }
      this.#touch();
    });
  }

  #enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.#chain.then(fn);
    // the chain only ORDERS calls: a rejection reaches the caller through `result`, and the next call must still run
    this.#chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** one request of the worker; a worker that died (the deadline, a crash) is dropped so the next call starts afresh */
  async #ask(db: CatalogWorker, message: Record<string, unknown>, what: string, transfer: ArrayBuffer[] = []): Promise<Extract<Reply, { ok: true }>> {
    let reply: Reply;
    try {
      reply = await db.request(message, message["op"] === "init" ? Math.max(this.#statementMs, MIN_START_MS) : this.#statementMs, what, transfer);
    } catch (e) {
      if (this.#db === db) { this.#db = null; this.#log(`catalog: ${errorMessage(e)}`); }
      throw e;
    }
    if (!reply.ok) throw new Error(reply.message);
    return reply;
  }

  async #ensureStarted(): Promise<CatalogWorker> {
    if (this.#db !== null && this.#db.alive) return this.#db;
    this.#db = null;
    const roles = this.#roles;
    const t0 = Date.now();
    // ONE TABLE'S REFUSED DDL NEVER STOPS THE OTHERS (issue 1197: a column of a type newer than the catalog's Postgres,
    // `oid8` from Postgres 19, refused the start, and every statement of every session failed). The tables a refused
    // statement belongs to (`catalogDdlOwned`) are left out and said, and the start is tried again without them. Each
    // try leaves out one table at least, so it ends. A refused statement of no table is the start's failure, as before.
    // ONE PASS FINDS ALL OF THEM (issue 1206: a boot for each table refused, ~2 s each): the worker finds every table
    // refused in one pass of the DDL and rolls it back, and the next try boots afresh, so a start that leaves tables out
    // takes two boots, not one a table. Never the same instance: the pass rolled back took OIDs, and a start of the tables
    // served gives each the OIDs a fresh boot of them gives (a driver caches a type's OID by its data source)
    const asked = this.#schema;
    let schema = asked;
    const refusedBy = new Map<string, string>();
    let db = new CatalogWorker();
    for (;;) {
      const owned = catalogDdlOwned(schema);
      let started: Extract<Reply, { ok: true }>;
      try {
        started = await this.#ask(db, { op: "init", statements: [CATALOG_BASE_SQL, ...owned.map((s) => s.statement), ...catalogRoles(schema, roles), ...this.#setup],
          owners: [[], ...owned.map((s) => s.tables)], optional: [...catalogDefaults(schema), ...catalogViews(schema, roles), ...this.#policies] }, "its start");
      } catch (e) {
        // the half-made worker is discarded so the next `run` tries afresh
        await db.terminate();
        // a client reads this on the wire: the catalog's words, never its engine's name
        throw new Error(`the catalog could not start: ${errorMessage(e)}`, { cause: e });
      }
      const left = started.leftOut ?? [];
      if (left.length === 0) {
        // each left-out default or view: one line, once per schema (the instance starts again after every idle stop)
        for (const r of started.refused ?? []) this.#sayOnce(leftOutLine(r), r.statement);
        break;
      }
      for (const l of left) if (!refusedBy.has(l.table)) refusedBy.set(l.table, l.reason);
      schema = withoutTables(schema, new Set(left.map((l) => l.table)));
      await db.terminate();
      db = new CatalogWorker();
    }
    this.#db = db;
    await this.#leaveOut(db, asked, refusedBy, schema);
    this.#log(`catalog: PGlite started in ${Date.now() - t0} ms with ${schema.tables.length} table(s)${roles.size > 0 ? ` and ${roles.size} role(s)` : ""}`);
    this.#touch();
    return db;
  }

  /** a line said once for this schema; its statement, where it has one, only under trace */
  #sayOnce(line: string, statement?: string): void {
    if (this.#said.has(line)) return;
    this.#said.add(line);
    this.#log(line);
    if (statement !== undefined && this.#trace) this.#log(`trace catalog: the statement left out: ${statement}`);
  }

  /** the tables a start left out (`#ensureStarted`), each said once a schema in a person's words (`leftOutReason`). The
   *  types the catalog lacks are asked of the instance just started, in one query over every column of theirs. */
  async #leaveOut(db: CatalogWorker, asked: PgSchema, refusedBy: ReadonlyMap<string, string>, served: PgSchema): Promise<void> {
    const left = new Map<string, string>();
    if (refusedBy.size > 0) {
      const tables = asked.tables.filter((t) => refusedBy.has(tableKey(t)));
      const types = [...new Set(tables.flatMap((t) => t.columns.flatMap((c) => ownTypeOf(c) ?? [])))];
      let missing = new Set<string>();
      try {
        const reply = await this.#ask(db, { op: "query", sql: `SELECT t FROM unnest(ARRAY[${types.map(literal).join(", ")}]::text[]) AS t WHERE pg_catalog.to_regtype(t) IS NULL` }, "a query");
        missing = new Set((reply.rows ?? []).map((r) => String(r["t"])));
        // what `probe` decides by from now on, without a start (`catalogVerdict`): only a type of the catalog's build, a
        // plain name (its array's too) no DDL of Mason's declares, never one a schema's DDL may make (citext's, a table's
        // row type, an enum's), which another schema has (the review of PR 1221: citext learnt so refused every citext
        // table after it for the run)
        const own = new Set(asked.tables.flatMap((t) => [t.name, ...t.columns.flatMap((c) => c.spelled !== undefined && ownTypeOf(c) === null ? [typeNameParts(c.spelled.replace(/\[\]$/, "")).name] : [])]));
        for (const t of missing) if (/^[a-z_][a-z0-9_]*(\[\])?$/.test(t) && !/^citext(\[\])?$/.test(t) && !own.has(t.replace(/\[\]$/, ""))) this.#missing.add(t);
      } catch (e) {
        // the reason is then the catalog's own words, which name the type too
        this.#log(`catalog: the types it lacks could not be read: ${errorMessage(e)}`);
      }
      // CITEXT IS NO TYPE THE CATALOG LACKS where the table would have its extension: a column of citext makes it, the
      // table's own or one served beside it, though the instance asked made none (the review of PR 1221: a table of citext
      // beside one of oid8 was told to leave out its citext column too). Its array is missing only with neither
      const citextOf = (s: { columns: PgTable["columns"] }): boolean => s.columns.some((c) => ownTypeOf(c) === "citext");
      const servedCitext = served.tables.some(citextOf);
      for (const t of tables) {
        const lacks = new Set([...missing].filter((x) => x !== "citext" && !(x === "citext[]" && (servedCitext || citextOf(t)))));
        const why = leftOutReason(t, refusedBy.get(tableKey(t))!, lacks);
        left.set(tableKey(t), why);
        this.#tell(tableKey(t), why);
      }
    }
    this.#leftOut = left;
  }

  /** a table's left-out line, said once a reason (`#told`) */
  #tell(table: string, why: string): void {
    if (this.#told.get(table) === why) return;
    this.#told.set(table, why);
    this.#log(`catalog: ${table} is left out, so it is not served (every other table is): ${why}`);
  }

  /** whether this is the schema the catalog holds now (a `probe` of the schema the listener then asks for left it): the
   *  listener does not replace it with itself, which would start the instance again (server.ts `schema`). With tables
   *  left out, the schema it holds is the one asked for less them, which the sync then serves (issue 1206: a second
   *  start, which a statement waited for). Its DDL is all that is compared: the tables, views and collations */
  holds(schema: PgSchema): boolean {
    if (this.#schema === schema) return true;
    if (this.#leftOut.size === 0) return false;
    const ddlOf = (s: PgSchema): string => JSON.stringify([s.database, s.tables, s.views ?? [], s.collations ?? []]);
    return ddlOf(schema) === ddlOf(withoutTables(this.#schema, new Set(this.#leftOut.keys())));
  }

  /** the tables the last start left out, and why, in a person's words (`leftOutReason`), by `tableKey` */
  get leftOut(): ReadonlyMap<string, string> { return this.#leftOut; }

  /**
   * WHETHER THE CATALOG HOLDS EACH TABLE OF A SCHEMA, asked before any of them is said to be served (issue 1197: every
   * table was said synced while the catalog refused them all). The schema replaces the catalog's, the instance starts,
   * and the tables it left out are the answer. An instance that was not up before is stopped again, so a run nobody
   * queries keeps no catalog in memory.
   *
   * NO START WHERE THE CATALOG'S OWN FACTS DECIDE IT (issue 1206: adding 10 tables took 29 s against 5 s, a start for
   * each): a schema whose every table they decide (`catalogVerdict`) is answered at once, on no queue, so a session's
   * statement never waits on it and the instance is left as it is. Where they cannot tell, the catalog is started as
   * above (fail closed).
   */
  probe(schema: PgSchema): Promise<ReadonlyMap<string, string>> {
    const decided = catalogVerdict(schema, SHIPPED_FACTS, this.#missing);
    if (decided !== null) return Promise.resolve(this.#answer(schema, decided));
    // ONE step on the queue, the schema set inside it: a `replace` the listener makes meanwhile is a step of its own,
    // before or after, and the tables left out are always this schema's (`#ensureStarted` reads the schema it starts)
    return this.#enqueue(async () => {
      const wasUp = this.started;
      if (this.#schema !== schema) {
        this.#schema = schema;
        this.#policies = [];
        this.#leftOut = new Map();
        this.#said.clear();
        await this.#close("replaced for its check of the tables");
      }
      await this.#ensureStarted();
      const left = this.#leftOut;
      if (!wasUp) await this.#close("stopped after its check of the tables");
      return this.#answer(schema, left);
    });
  }

  /** a probe's answer, each table left out said once a reason (`#tell`); a table held forgets its line, so it is said
   *  again if it is left out again */
  #answer(schema: PgSchema, left: ReadonlyMap<string, string>): ReadonlyMap<string, string> {
    for (const t of schema.tables) {
      const why = left.get(tableKey(t));
      if (why === undefined) this.#told.delete(tableKey(t));
      else this.#tell(tableKey(t), why);
    }
    return left;
  }

  /** Every call resets the idle timer; the timer stops the instance only when nothing has used it since. */
  #touch(): void {
    this.#lastUsed = Date.now();
    if (this.#idleTimer) clearTimeout(this.#idleTimer);
    this.#arm(this.#idleMs);
  }

  #arm(ms: number): void {
    this.#idleTimer = setTimeout(() => { this.#idleTimer = null; void this.#idleStop(); }, ms);
    this.#idleTimer.unref();
  }

  #idleStop(): Promise<void> {
    return this.#enqueue(async () => {
      const idle = Date.now() - this.#lastUsed;
      if (idle < this.#idleMs) {
        // a call queued ahead of this one has touched the timer again (it armed a new one; it decides) — OR the firing
        // was a millisecond early by the wall clock (timers run on the monotonic clock, `lastUsed` on Date.now(), and
        // the two round differently): then nothing is armed, and an instance that returned here stayed up for good
        // (CI: ~820 MB until the next statement). Arm again for what is left, never leave it running.
        if (this.#idleTimer === null && this.#db !== null) this.#arm(Math.max(1, this.#idleMs - idle));
        return;
      }
      await this.#close(`stopped after ${Math.round(this.#idleMs / 1000)} s idle`);
    });
  }

  async #close(why: string): Promise<void> {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer);
      this.#idleTimer = null;
    }
    const db = this.#db;
    if (!db) return;
    this.#db = null;
    if (db.alive) {
      try {
        await this.#ask(db, { op: "close" }, "its close");
      } catch (e) {
        // the instance is discarded either way (terminated below); the failure is reported, not hidden
        this.#log(`catalog: PGlite did not close cleanly: ${errorMessage(e)}`);
      }
    }
    await db.terminate();
    this.#log(`catalog: PGlite ${why}`);
  }
}
