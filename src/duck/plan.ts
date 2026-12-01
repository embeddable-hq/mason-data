/**
 * ONE STATEMENT'S DUCKDB PLAN (docs/DESIGN.md "Postgres decides, DuckDB computes"): Postgres's analysis of
 * it (src/duck/analyze.ts) — its refusal, or its result's columns and its parameters' types — and the DuckDB SQL that
 * computes the same answer (src/duck/rewrite.ts), printed (pgsql-deparser) and read back to be sure it is the tree the
 * rewrite meant. The Postgres listener asks for a plan at Parse (and for each statement of a simple query), and keeps it
 * per text until the schema changes.
 */
import { deparseSync, QuoteUtils } from "pgsql-deparser";
import type { Node } from "libpg-query";
import { HELD_ROW_INPUT, HELD_TYPE_INPUT } from "../api/postgres/schema.ts";
import { CATALOG_FORMS, heldName, heldType, isHeldArray, PARAM_ARRAYS, type SourceForms } from "./held-types.ts";
import { collationOids, extendedReads, FIRST_USER_OID, functionsCalled, nulledRowTables, outerJoinQuestions, outputExpressions, textOrdering, type TreeValue, type Unmatched } from "./pgtree.ts";
import { gapRefusal, StatementError, type DuckPlan } from "./statement.ts";
import { parseSql } from "../api/postgres/parser.ts";
import { analyze, catalogRows, readParameters } from "./analyze.ts";
import { CATALOG_BASE_SQL, sessionSetSql, type SessionState } from "../api/postgres/catalog.ts";
import { argumentTypes, describeKeys, nameUserKeys, heldUses, nullTested, resolvedKeys } from "./resolved.ts";
import { expandViews, MAX_VIEW_DEPTH, viewRefused } from "./views.ts";
import { selectListAfterLimit } from "./late.ts";
import { libcBounded } from "./libc-bound.ts";
import { pgTyplen } from "./types.ts";
import { sampleRefusal } from "./tablesample.ts";
import type { CopyState } from "./sync.ts";
import { giveTurns, datumText, masonCalls, rewrite, treeDifference, Unrewritable, type EnumTypes, type RowColumn } from "./rewrite.ts";
import type { CollationResolver, StatementCollations } from "./collation.ts";
import { exposes, hideKept, readKey, searchSchemas, VISIBLE_CATALOG, type KeptLookup, type KeptRoutes } from "./kept-route.ts";
import { distinctCountTables, distinctKeyCounts, groupedLimitTables, primaryKeysOf, uniqueColumnsOf, uniqueColumnsSql } from "./distinct-key.ts";
import type { PrimaryKeys } from "./distinct-key.ts";
import { enforceGrants, type RoleGrants } from "./grants.ts";
import { ownPrefix } from "./own-names.ts";
import { attributeRefused, expandRowFilters, wallStatistics, wallSwitch, type Walls } from "./row-filter.ts";
import type { PgAnalysis } from "./analyze.ts";
import type { BucketLookup, ScaleLookup } from "./rewrite.ts";
import { scaledOf } from "./scale-column.ts";
import { bucketOf } from "./bucket-column.ts";
import { mayKeepRows } from "./admission.ts";
import { numberedOf, type NumberedLookup, type NumberedRead } from "./reference-keys.ts";
import { analysedRelations, routeLookups } from "./key-lookup.ts";

const JSON_OID = 114, JSONB_OID = 3802, NUMERIC_OID = 1700, TIMESTAMPTZ_OID = 1184;
/** pg_catalog.pg_typeof(any): its argument's type named by the catalog (src/duck/rewrite.ts) */
const PG_TYPEOF = 1619;

/** a copied table's rows as the sync counted them, by its schema as written or else the first schema of the search_path
 *  that holds a copy of its name (src/duck/late.ts `LateContext.rows`); null where no copy says */
function copiedRows(copies: readonly CopyState[], schemas: readonly string[]): (schema: string | null, name: string) => number | null {
  const of = (source: string): number | null => { const c = copies.find((x) => x.source === source); return c === undefined || c.phase !== "copied" ? null : c.rows; };
  return (schema, name) => {
    if (schema !== null) return of(`${schema}.${name}`);
    const found = schemas.find((s) => copies.some((c) => c.source === `${s}.${name}`));
    return found === undefined ? null : of(`${found}.${name}`);
  };
}

/** what the rewrite asks of the stored JSON paths (src/duck/kept-route.ts KeptLookup): the copied table and column of
 *  each json or jsonb column the statement reads from a table (Typed.relation), by the catalog's OIDs; null when it
 *  reads none */
async function keptLookup(catalog: (bytes: Uint8Array) => Promise<Uint8Array>, types: ReadonlyMap<number, ReadonlyArray<{ type: number; relation?: { relid: number; attno: number } }>>,
  kept: KeptRoutes): Promise<KeptLookup | null> {
  const wanted = new Map<string, { relid: number; attno: number }>();
  for (const t of [...types.values()].flat()) if (t.relation !== undefined && (t.type === JSON_OID || t.type === JSONB_OID)) wanted.set(`${t.relation.relid}.${t.relation.attno}`, t.relation);
  if (wanted.size === 0) return null;
  const pairs = [...wanted.values()].map((r) => `(${Math.trunc(r.relid)}, ${Math.trunc(r.attno)})`).join(", ");
  const rows = await catalogRows(catalog, `SELECT c.oid::text, a.attnum::text, n.nspname, c.relname, a.attname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ` +
    `JOIN pg_attribute a ON a.attrelid = c.oid WHERE (c.oid::int8, a.attnum::int8) IN (${pairs}) AND c.relkind = 'r' AND NOT a.attisdropped`);
  const at = new Map(rows.map(([relid, attno, schema, table, column]) => [`${relid}.${attno}`, { source: `${schema}.${table}`, column: column! }]));
  return { at: (relid, attno) => at.get(`${relid}.${attno}`) ?? null, ready: (read) => kept.ready(read) };
}

/** THE PLAIN NUMERICS THE STATEMENT READS FROM A TABLE WHOSE COPY HOLDS EACH VALUE'S OWN SCALE (src/duck/scale-column.ts):
 *  each such column's hidden scale column by the catalog's OIDs (Typed.relation), the listener saying which copies hold
 *  one (`SCALED_KEY` in `userTypes`); null when it reads none */
async function scaleLookup(catalog: (bytes: Uint8Array) => Promise<Uint8Array>, types: ReadonlyMap<number, ReadonlyArray<{ type: number; typmod: number; relation?: { relid: number; attno: number } }>>,
  userTypes: ReadonlyMap<string, number>): Promise<ScaleLookup | null> {
  // each scaled column's hidden column, by schema, table and column
  const hidden = new Map<string, string>();
  for (const k of userTypes.keys()) { const s = scaledOf(k); if (s !== null) hidden.set(JSON.stringify([s.schema, s.table, s.column]), s.hidden); }
  if (hidden.size === 0) return null;
  const wanted = new Map<string, { relid: number; attno: number }>();
  for (const t of [...types.values()].flat()) if (t.relation !== undefined && t.type === NUMERIC_OID && t.typmod < 0) wanted.set(`${t.relation.relid}.${t.relation.attno}`, t.relation);
  if (wanted.size === 0) return { at: () => null, named: (source, column) => { const dot = source.indexOf("."); return hidden.get(JSON.stringify([source.slice(0, dot), source.slice(dot + 1), column])) ?? null; } };
  const pairs = [...wanted.values()].map((r) => `(${Math.trunc(r.relid)}, ${Math.trunc(r.attno)})`).join(", ");
  const rows = await catalogRows(catalog, `SELECT c.oid::text, a.attnum::text, n.nspname, c.relname, a.attname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ` +
    `JOIN pg_attribute a ON a.attrelid = c.oid WHERE (c.oid::int8, a.attnum::int8) IN (${pairs}) AND c.relkind = 'r' AND NOT a.attisdropped`);
  const at = new Map(rows.flatMap(([relid, attno, schema, table, column]) => {
    const name = hidden.get(JSON.stringify([schema, table, column]));
    return name === undefined ? [] : [[`${relid}.${attno}`, name] as const];
  }));
  return { at: (relid, attno) => at.get(`${relid}.${attno}`) ?? null,
    named: (source, column) => { const dot = source.indexOf("."); return hidden.get(JSON.stringify([source.slice(0, dot), source.slice(dot + 1), column])) ?? null; } };
}

/**
 * THE REFERENCES WHOSE KEYS THE SYNCED DATA NUMBERS (src/duck/reference-keys.ts), among the tables the statement reads:
 * each side's table and key columns by the catalog's OIDs and numbers (Typed.relation), the listener saying which are
 * numbered (`NUMBERED_KEY` in `userTypes`); null when none is, or the statement reads no table of one.
 */
async function numberedLookup(catalog: (bytes: Uint8Array) => Promise<Uint8Array>, types: ReadonlyMap<number, ReadonlyArray<{ relation?: { relid: number; attno: number } }>>,
  userTypes: ReadonlyMap<string, number>): Promise<NumberedLookup | null> {
  const refs = [...userTypes.keys()].flatMap((k) => { const r = numberedOf(k); return r === null ? [] : [r]; });
  if (refs.length === 0) return null;
  const relids = new Set<number>();
  for (const t of [...types.values()].flat()) if (t.relation !== undefined) relids.add(Math.trunc(t.relation.relid));
  if (relids.size === 0) return null;
  const rows = await catalogRows(catalog, `SELECT c.oid::text, n.nspname, c.relname, a.attnum::text, a.attname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ` +
    `JOIN pg_attribute a ON a.attrelid = c.oid WHERE c.oid::int8 IN (${[...relids].join(", ")}) AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`);
  // each table the statement reads, by its schema and name: its OID and its columns' numbers by name
  const tables = new Map<string, { relid: number; attnos: Map<string, number> }>();
  for (const [relid, schema, table, attno, column] of rows) {
    const key = JSON.stringify([schema, table]);
    const t = tables.get(key) ?? { relid: Number(relid), attnos: new Map<string, number>() };
    t.attnos.set(column!, Number(attno));
    tables.set(key, t);
  }
  const read = (side: { schema: string; table: string; columns: string[]; hidden: string }): (NumberedRead & { relid: number }) | null => {
    const t = tables.get(JSON.stringify([side.schema, side.table]));
    const attnos = side.columns.map((c) => t?.attnos.get(c));
    return t === undefined || attnos.some((a) => a === undefined) ? null : { relid: t.relid, schema: side.schema, table: side.table, attnos: attnos as number[], hidden: side.hidden };
  };
  const between = new Map<string, Array<{ from: NumberedRead; to: NumberedRead }>>();
  for (const r of refs) {
    const from = read(r.from), to = read(r.to);
    if (from === null || to === null) continue;
    const key = `${from.relid}.${to.relid}`;
    between.set(key, [...between.get(key) ?? [], { from, to }]);
  }
  return between.size === 0 ? null : { between: (fromRelid, toRelid) => between.get(`${fromRelid}.${toRelid}`) ?? [] };
}

/** THE TIMESTAMPTZ COLUMNS THE STATEMENT READS FROM A TABLE WHOSE COPY HOLDS EACH VALUE'S 15-MINUTE BUCKET
 *  (src/duck/bucket-column.ts): each such column's hidden bucket column by the catalog's OIDs (Typed.relation), the
 *  listener saying which copies hold one (`BUCKET_KEY` in `userTypes`); null when it reads none */
async function bucketLookup(catalog: (bytes: Uint8Array) => Promise<Uint8Array>, types: ReadonlyMap<number, ReadonlyArray<{ type: number; relation?: { relid: number; attno: number } }>>,
  userTypes: ReadonlyMap<string, number>, copies: readonly CopyState[]): Promise<BucketLookup | null> {
  const hidden = new Map<string, string>();
  for (const k of userTypes.keys()) { const b = bucketOf(k); if (b !== null) hidden.set(JSON.stringify([b.schema, b.table, b.column]), b.hidden); }
  if (hidden.size === 0) return null;
  const wanted = new Map<string, { relid: number; attno: number }>();
  for (const t of [...types.values()].flat()) if (t.relation !== undefined && t.type === TIMESTAMPTZ_OID) wanted.set(`${t.relation.relid}.${t.relation.attno}`, t.relation);
  if (wanted.size === 0) return null;
  const pairs = [...wanted.values()].map((r) => `(${Math.trunc(r.relid)}, ${Math.trunc(r.attno)})`).join(", ");
  const rows = await catalogRows(catalog, `SELECT c.oid::text, a.attnum::text, n.nspname, c.relname, a.attname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ` +
    `JOIN pg_attribute a ON a.attrelid = c.oid WHERE (c.oid::int8, a.attnum::int8) IN (${pairs}) AND c.relkind = 'r' AND NOT a.attisdropped`);
  const at = new Map(rows.flatMap(([relid, attno, schema, table, column]) => {
    const name = hidden.get(JSON.stringify([schema, table, column]));
    return name === undefined ? [] : [[`${relid}.${attno}`, name] as const];
  }));
  // each table's rows as the sync counted them (a plan made in UTC reads it: src/duck/rewrite.ts `UTC_BUCKET_ROWS`)
  const counted = copiedRows(copies, []);
  const tableRows = new Map(rows.map(([relid, , schema, table]) => [Number(relid), counted(schema!, table!)] as const));
  return at.size === 0 ? null : { at: (relid, attno) => at.get(`${relid}.${attno}`) ?? null, rows: (relid) => tableRows.get(relid) ?? null };
}

/** the copies that hold a hidden column of a plain numeric's scale (`SCALED_KEY`) or a timestamptz's bucket
 *  (`BUCKET_KEY`), `schema.table`: a statement that lists one's columns without naming them reads its view of its
 *  visible columns (`hideKept`), stored JSON paths on or off */
function scaledTables(userTypes: ReadonlyMap<string, number>): Set<string> {
  const out = new Set<string>();
  for (const k of userTypes.keys()) { const s = scaledOf(k) ?? bucketOf(k); if (s !== null) out.add(`${s.schema}.${s.table}`); }
  return out;
}

/** the count(DISTINCT x) of the statement that are count(x) (src/duck/distinct-key.ts), by their offsets into the
 *  analysed text: x unique by the CATALOG's own pg_index — the source's keys as the catalog declares them — read only
 *  for a statement that counts DISTINCT values at all */
async function distinctKeys(catalog: (bytes: Uint8Array) => Promise<Uint8Array>, tree: PgAnalysis["tree"]): Promise<ReadonlySet<number>> {
  const relids = distinctCountTables(tree);
  if (relids.length === 0) return new Set();
  return distinctKeyCounts(tree, uniqueColumnsOf(await catalogRows(catalog, uniqueColumnsSql(relids))));
}

/** THE PRIMARY KEYS OF THE TABLES A STATEMENT READS, read only where it holds a whole row an outer join may NULL-extend
 *  (`nulledRowTables`): a key column NULL is the row NULL-extended (src/duck/rewrite.ts `rowPresence`, issue 1008). The
 *  catalog's primary key is the key Mason syncs the table by, which the sync holds to the source before each read
 *  (src/cdc/key-held.ts), and no row of the copy has a NULL in it. A NOT NULL column that is no key may lose its NOT NULL
 *  on the source after the catalog read it, so it is never asked */
async function rowKeys(catalog: (bytes: Uint8Array) => Promise<Uint8Array>, tree: PgAnalysis["tree"]): Promise<PrimaryKeys> {
  const relids = nulledRowTables(tree);
  return relids.length === 0 ? new Map() : primaryKeysOf(await catalogRows(catalog, uniqueColumnsSql(relids)));
}

/**
 * WHICH WHOLE ROWS AN OUTER JOIN MAY STILL LEAVE UNMATCHED WHERE THEY ARE READ, and how each is told (src/duck/pgtree.ts
 * `extendedReads`, the planner's reduction of outer joins), by offset; null where the statement holds no whole row an
 * outer join may NULL-extend, so it asks the catalog nothing. pg_proc says which functions are strict and which volatile
 */
async function extendedRows(catalog: (bytes: Uint8Array) => Promise<Uint8Array>, tree: PgAnalysis["tree"]): Promise<ReadonlyMap<number, Unmatched> | null> {
  const asked = outerJoinQuestions(tree);
  if (asked === null) return null;
  const procs = asked.functions.length === 0 ? [] : await catalogRows(catalog, `SELECT oid::text, proisstrict::text, provolatile::text FROM pg_catalog.pg_proc WHERE oid IN (${asked.functions.map((f) => String(Math.trunc(f))).join(", ")})`);
  const strict = new Set(procs.filter((r) => r[1] === "true").map((r) => Number(r[0])));
  const volatile = new Set(procs.filter((r) => r[2] === "v").map((r) => Number(r[0])));
  return extendedReads(tree, { strict, volatile });
}

/** the primary keys that may prove a grouped LIMIT grouped by a whole key (src/duck/late.ts `keyFirst`), read only for a
 *  statement that has one */
async function joinKeys(catalog: (bytes: Uint8Array) => Promise<Uint8Array>, tree: PgAnalysis["tree"]): Promise<PrimaryKeys> {
  const relids = groupedLimitTables(tree);
  return relids.length === 0 ? new Map() : primaryKeysOf(await catalogRows(catalog, uniqueColumnsSql(relids)));
}

/** which of `functions` the catalog says are volatile: asked only of a statement with a derived read the list after the
 *  limit may read twice (src/duck/late.ts) */
async function volatileFunctions(catalog: (bytes: Uint8Array) => Promise<Uint8Array>, functions: number[]): Promise<Set<number>> {
  if (functions.length === 0) return new Set();
  const rows = await catalogRows(catalog, `SELECT oid::text FROM pg_proc WHERE provolatile = 'v' AND oid IN (${functions.map((f) => String(Math.trunc(f))).join(", ")})`);
  return new Set(rows.map(([oid]) => Number(oid)));
}

/**
 * DuckDB's keywords that Postgres's are not: a column named `at` (DuckDB's AT TIME ZONE) or `qualify` is an identifier
 * the deparser writes bare, as Postgres reads it, and DuckDB refuses as a syntax error. The deparser's one quoting
 * function (`QuoteUtils.quoteIdentifier`, its every bare identifier) also quotes these, read from DuckDB itself
 * (`duckdb_keywords()`, every category but the unreserved) by the store at the listener's start.
 */
const duckKeywords = new Set<string>();
const pgQuote = QuoteUtils.quoteIdentifier.bind(QuoteUtils);
export function quoteDuckKeywords(words: Iterable<string>): void {
  for (const w of words) duckKeywords.add(w.toLowerCase());
  QuoteUtils.quoteIdentifier = (ident: string): string => {
    const q = pgQuote(ident);
    return q === ident && duckKeywords.has(ident) ? `"${ident}"` : q;
  };
}


declare const PLANNED: unique symbol;
/**
 * DuckDB SQL made from a statement Postgres analysed, by the rewrite, and read back as itself: the ONLY SQL a session's
 * DuckDB connection runs (src/duck/store.ts `run`). Made here alone (tests/conventions.test.ts): a statement's own text
 * never reaches DuckDB — an EXPLAIN that did ran the write under it (a review finding).
 *
 * It carries the Mason functions its tree calls (`functions`, src/duck/rewrite.ts masonCalls), which decide how the
 * executor cancels it (src/duck/store.ts "HOW A STATEMENT IS CANCELLED") and what an EXPLAIN lists: decided once, here,
 * from the tree, and never read off `text` again (a text match took every `SELECT *` over a copy with a
 * stored JSON path for a calling statement, and none of them could be timed out or cancelled).
 */
export interface PlannedSql {
  readonly text: string;
  /** the `__mason_*` functions it calls, sorted; none: it is interrupted and closed at once when cancelled */
  readonly functions: readonly string[];
  /**
   * a LEFT lateral of a list it leaves DuckDB's delimiter join that a row count on the wire would stream
   * (src/duck/rewrite.ts leftLateral, docs/DESIGN.md "A LEFT lateral of a list"): an Execute that sets one runs the
   * plan made again with that bound asserted (planDuck's `wireBound`), kept beside this one. Absent: no such lateral
   * (none, a LIMIT already bounds it, or an aggregate, a GROUP BY, a DISTINCT, a window or an ORDER BY reads every row)
   */
  readonly unboundedLateral?: true;
  /**
   * the parameters it reads as a json read's path (or an element or key of one) of a type whose bound value is the
   * path's text (src/duck/rewrite.ts `foldParam`; issues 465, 466): each such read is the function's here, and an
   * Execute that binds them runs the plan made again with their values (planDuck's `boundPaths`), so the read is the one
   * its literal would be. Absent: none
   */
  readonly pathParams?: readonly number[];
  /**
   * the numeric[] parameters it reads other than by ANY or ALL with a number (src/duck/rewrite.ts `param`): bound as a
   * list of doubles, which holds a NULL exactly and nothing else, so an Execute that binds another value to one is
   * refused (`numeric-array-parameter`, src/api/postgres/server.ts `duckValues`). Absent: none
   */
  readonly wholeNumericArrays?: readonly number[];
  /**
   * it only scans and filters: no join, group, sort, window or aggregate that keeps rows (src/duck/admission.ts
   * `mayKeepRows`, read off the tree), so it is light however many rows it reads and is never weighed before it runs.
   * Absent: it may keep rows, and the engine's plan says how many (`keptRows`)
   */
  readonly keepsNone?: true;
  /**
   * it joins on the hidden integer keys of references (src/duck/rewrite.ts `referenceJoins`): the hidden columns it
   * reads, which src/duck/store.ts checks numbered in the statement's own transaction before it runs it (`numbersHold`),
   * and the same statement planned on the keys' own columns, which it runs where one is not. Absent: it reads none
   */
  readonly numbers?: { readonly sides: readonly NumberedRead[]; readonly plain: PlannedSql };
  readonly [PLANNED]: true;
}

/**
 * EVERY TYPE THAT HOLDS A CITEXT, to any depth, by the catalog's structure: citext itself; an array by its element
 * (`typelem`, a nested array is the same type); a domain by its base (`typbasetype`); a composite by its attributes; a
 * range by its subtype and a multirange by its range (PR 674 shrink 2: an array of citext compared by bytes in a
 * quantified subquery). One recursive term, since Postgres takes the recursive reference once.
 */
export const CITEXT_HELD = "WITH RECURSIVE held(oid) AS (SELECT oid FROM pg_type WHERE typname = 'citext' UNION " +
  "SELECT t.oid FROM pg_type t, held h WHERE t.typelem = h.oid OR t.typbasetype = h.oid " +
  "OR (t.typrelid <> 0 AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = t.typrelid AND a.attnum > 0 AND NOT a.attisdropped AND a.atttypid = h.oid)) " +
  "OR EXISTS (SELECT 1 FROM pg_range r WHERE (r.rngtypid = t.oid AND r.rngsubtype = h.oid) OR (r.rngmultitypid = t.oid AND r.rngtypid = h.oid))) " +
  "SELECT oid::text FROM held";

/**
 * `verified`: what the oracle has held to Postgres (src/duck/verified.ts). A statement using anything else is REFUSED,
 * by name — never answered by a rewrite nobody checked. null only for the oracle itself, which records what it verifies.
 */
/**
 * A statement's parameter values as DuckDB must read them: what Postgres's input function made of each (readParameters,
 * src/duck/analyze.ts), written back in a form DuckDB reads to the same value. A value Postgres refuses is refused with
 * its error (`'1.5'` for a smallint: 22P02). A value of a held type is written as the source writes it (`forms`, issue 1198).
 */
export async function duckParameters(catalog: (bytes: Uint8Array) => Promise<Uint8Array>, oids: readonly number[], values: readonly (string | null)[],
  under: SessionState, forms: SourceForms = CATALOG_FORMS): Promise<(string | null)[]> {
  const read = await readParameters(catalog, oids, values, under);
  if ("refused" in read) {
    const f = read.refused;
    throw new StatementError({ code: f.C ?? "22P02", message: f.M ?? "invalid parameter value", ...(f.D ? { detail: f.D } : {}), ...(f.H ? { hint: f.H } : {}) }, "");
  }
  // a text[] value DuckDB's list cannot hold as Postgres read it: refused by name, as its literal is
  if ("gap" in read) {
    throw read.gap === "multidim-array"
      ? gapRefusal("multidim-array", `a multi-dimensional array as parameter $${read.parameter} is not supported by Mason`, "bind a one-dimensional array")
      : gapRefusal("array-lower-bound", `an array whose subscripts do not start at 1 as parameter $${read.parameter} is not supported by Mason`, "bind the array without its bounds ('{a,b}', not '[2:3]={a,b}')");
  }
  const le = (n: bigint, bytes: number): number[] => Array.from({ length: bytes }, (_, k) => Number((BigInt.asUintN(bytes * 8, n) >> BigInt(8 * k)) & 255n));
  // one value of a scalar type, as DuckDB reads it
  const duckText = (oid: number, text: string): string | null => {
    if (/^-?infinity$/.test(text)) return text;
    if (oid === 1082) return datumText(1082, le(BigInt(text), 4));
    if (oid === 1114 || oid === 1184) return datumText(oid, le(BigInt(text), 8));
    if (oid === 1186) { const [m, d, us] = text.split(" "); return `${m} months ${d} days ${us} microseconds`; }
    return forms.written(oid, text);
  };
  return values.map((v, i) => {
    const r = read.values[i];
    if (v === null || r === undefined || r === null) return v;
    // an array: the JSON list of its elements' texts, each as DuckDB reads its element type (Rewriter.param reads it)
    const element = PARAM_ARRAYS.get(r.oid);
    if (element !== undefined) return JSON.stringify((JSON.parse(r.text) as Array<string | null>).map((e) => e === null ? null : duckText(element, e)));
    return duckText(r.oid, r.text);
  });
}

/**
 * THE WAY OUT OF `relation "x" does not exist`, from the sync's copy state (`Sync.state`, the one reader: a
 * table added and still copying was told "mason add x copies it", which it already was). A table the catalog does not
 * hold is one of: added and waiting its turn, added and copying (how far), added and failed (why, and when it is tried
 * again), copied and left out of the catalog (its synced data could not be read, said in the log; a first sync the
 * catalog has not read yet is still copying in `Sync.state`, issue 920), or not added — the one `mason add` away.
 * `relation` is the name as Postgres wrote it: qualified, or bare, which matches an added table of that name (public's first).
 */
export function missingRelationHint(relation: string, copies: readonly CopyState[]): string {
  const matches = copies.filter((c) => c.source === relation || (!relation.includes(".") && c.source.endsWith(`.${relation}`)))
    .sort((a, b) => Number(b.source.startsWith("public.")) - Number(a.source.startsWith("public.")));
  const c = matches[0];
  const served = "it is served once its first sync commits; mason wait waits for it (mason status shows how far it is)";
  if (c === undefined) return `a table is in Mason once it is added: mason add ${relation} syncs it (mason tables lists the database's)`;
  switch (c.phase) {
    case "waiting": return c.syncWaits === undefined ? `${c.source} is added and waits its turn to be synced: ${served}`
      : `${c.source} is added, and its first sync waits for an open transaction on the database to end (mason status says which): ${served}`;
    case "copying": {
      // the share is of the heap's PAGES read (`CopyProgressView.share`: exact, so it never moves backwards), the count
      // the rows the committed chunks and the ones reading have in; a copy can outrun the source's estimate (Postgres's
      // statistics lag the table) and then says so, never a share that fell to 0 (the same class as mason
      // wait's bar: a share derived from an estimate must never move backwards)
      const p = c.progress;
      const so = c.rowsSoFar === null || c.rowsSoFar === undefined ? null : c.rowsSoFar + (p?.rowsReading ?? 0), of = c.rowsEstimate ?? null;
      const share = p === undefined ? "" : `${Math.floor(p.share * 100)}% of its pages read, `;
      const how = so === null ? `${share}its rows are being read`
        : of === null || of <= 0 ? `${share}about ${so} rows so far`
        : so > of ? `${share}${so} rows so far, past the ~${of} estimated`
        : `${share}about ${so} of ~${of} rows so far${p === undefined ? `, ${Math.min(99, Math.floor((so / of) * 100))}%` : ""}`;
      return `${c.source} is added and being synced (${how}): ${served}`;
    }
    case "failed": return `${c.source} is added, but its first sync failed: ${c.error ?? "no reason recorded"}; mason logs says more`;
    // synced, and left out of the catalog (issue 1197): why, and the way out
    case "copied": return c.notServed !== undefined ? `${c.source} is synced, but it is not served: ${c.notServed}`
      : `${c.source} was just synced and joins the catalog as it is rebuilt: run the statement again in a moment (if it stays missing, mason logs says why)`;
  }
}

/**
 * THE TREE AS TEXT, DuckDB's `COLUMNS(…)` (decidedByKey's star, the statistics wall) unquoted: it is an expression only so,
 * and the deparser quotes the keyword. Marked in the tree, never found in the printed text, where a literal or a name may
 * hold the same characters: each call printed under a name the text holds nowhere else (the count says so), then that name
 * replaced. No statement Postgres accepted calls a function "columns" (Postgres has none), and the read-back checks the text.
 */
function printed(tree: Node, statement: string): string {
  const calls: Array<{ String: { sval: string } }> = [];
  const collect = (v: unknown): void => {
    if (Array.isArray(v)) { v.forEach(collect); return; }
    if (typeof v !== "object" || v === null) return;
    const name = (v as { FuncCall?: { funcname?: Array<{ String?: { sval: string } }> } }).FuncCall?.funcname;
    if (name?.length === 1 && name[0]?.String?.sval === "columns") calls.push(name[0] as { String: { sval: string } });
    Object.values(v).forEach(collect);
  };
  collect(tree);
  if (calls.length === 0) return deparseSync(tree, { pretty: false });
  // a text holds a mark at most once per few characters; a count that never agrees is a call the deparser does not print
  const bound = deparseSync(tree, { pretty: false }).length;
  for (let i = 0; i <= bound; i++) {
    const mark = `__mason_columns_${i}`;
    for (const c of calls) c.String.sval = mark;
    const text = deparseSync(tree, { pretty: false });
    for (const c of calls) c.String.sval = "columns";
    if (text.split(`${mark}(`).length - 1 === calls.length) return text.replaceAll(`${mark}(`, "COLUMNS(");
  }
  throw new StatementError({ code: "0A000", message: "Mason cannot print this statement for the engine (a Mason gap: report it, with the statement)" }, statement);
}

/**
 * A CHAIN'S CHILD READS ITS PARENT'S SIDE TABLE (src/duck/generated.ts, issue 124 stage 2): on the finished tree, each
 * read of a table `relations` names is swapped for the table it maps to, in the same schema, under the name the statement
 * read it by (its alias, else the table's own), so every column the rewrite qualified still binds. A bare name is the
 * search path's first schema's (a generated table is planned under `public`), and a bare name a WITH in scope holds is a
 * CTE's, never swapped. Every table named must be met: a read left on the served table would read the old parent, so
 * one not met throws. The read-back below holds the swapped text to the tree, as any other.
 */
function swapRelations(tree: unknown, relations: ReadonlyMap<string, string>, schemas: readonly string[]): void {
  const met = new Set<string>();
  const walk = (v: unknown, ctes: ReadonlySet<string>): void => {
    if (Array.isArray(v)) { for (const x of v) walk(x, ctes); return; }
    if (typeof v !== "object" || v === null) return;
    const o = v as Record<string, unknown>;
    const r = o.RangeVar as { schemaname?: string; relname: string; alias?: { aliasname: string } } | undefined;
    if (r !== undefined) {
      if (r.schemaname === undefined && ctes.has(r.relname)) return;
      const key = `${r.schemaname ?? schemas[0] ?? "public"}.${r.relname}`;
      const to = relations.get(key);
      if (to !== undefined) { r.alias ??= { aliasname: r.relname }; r.relname = to; met.add(key); }
      return;
    }
    // a column by the table's schema-qualified name (`public.counts.tenant_id`, valid Postgres): the swapped table is
    // read under its own name as an alias, which binds no schema, so the column is named by that alias alone
    const fields = (o.ColumnRef as { fields?: unknown[] } | undefined)?.fields;
    if (fields !== undefined && fields.length >= 3) {
      const sval = (x: unknown): string | undefined => (x as { String?: { sval?: string } } | undefined)?.String?.sval;
      const schema = sval(fields[fields.length - 3]), table = sval(fields[fields.length - 2]);
      if (schema !== undefined && table !== undefined && relations.has(`${schema}.${table}`)) (o.ColumnRef as { fields: unknown[] }).fields = fields.slice(-2);
      return;
    }
    const list = (o.withClause as { ctes?: Array<{ CommonTableExpr?: { ctename?: string } }> } | undefined)?.ctes;
    const scope = list === undefined ? ctes : new Set([...ctes, ...list.map((c) => c.CommonTableExpr?.ctename ?? "")]);
    for (const x of Object.values(o)) walk(x, scope);
  };
  walk(tree, new Set());
  const missed = [...relations.keys()].filter((k) => !met.has(k));
  if (missed.length > 0) throw new Error(`a generated table's plan does not read ${missed.join(", ")} by a name it can swap (Mason bug: report it)`);
}

/** what a statement is planned from: `planDuck`'s one argument */
export interface PlanOptions {
  catalog: (bytes: Uint8Array) => Promise<Uint8Array>;
  text: string;
  stmt: Node;
  base: number;
  paramOids: readonly number[];
  searchPath: string;
  timeZone: string;
  /** the session's DateStyle (src/api/postgres/catalog.ts SessionState): Postgres folds a literal date in its order */
  dateStyle?: string;
  /** what each collation of the analysis means (src/duck/collation.ts): built once per listener */
  collations: CollationResolver;
  verified: ReadonlyMap<string, string> | null;
  userTypes?: ReadonlyMap<string, number>;
  copies?: () => readonly CopyState[];
  depth?: number;
  kept?: KeptRoutes | null;
  wireBound?: boolean;
  /** the values an Execute bound to the parameters the plan reads as a json path (PlannedSql.pathParams), as Postgres
   *  read them (src/duck/analyze.ts readParameters), by number: each such read is made as its constant */
  boundPaths?: ReadonlyMap<number, string>;
  grants?: RoleGrants | null | undefined;
  walls?: Walls | null;
  /** a generated table's run (src/duck/generated.ts): `schema.table` → the table read in its place, in the same schema */
  relations?: ReadonlyMap<string, string>;
  /** the generated planner's ask for each output column's followed analysed expression (`DuckPlan.outputs`): only it
   *  reads them, so a wire statement never pays for them (PR 202 round 14) */
  outputs?: boolean;
  /** false: no join reads a reference's hidden integer keys (src/duck/reference-keys.ts), the plan a statement that
   *  reads them runs where a row is not numbered (`PlannedSql.numbers`) */
  numbers?: boolean;
  /** how the source writes a held type's text where the catalog Postgres writes it otherwise (src/duck/held-types.ts) */
  forms?: SourceForms;
}

/** The catalog declares a type the source made with nothing over it (`PgColumn.made`), so what its analysis says is not
 *  there (an `=`, an order, a field of a composite) the source may have: Mason's gap, never Postgres's refusal. */
async function madeTypeRefusal(catalog: Parameters<typeof catalogRows>[0], code: string | undefined, message: string | undefined, text: string): Promise<StatementError | null> {
  if (message === undefined || (code !== "42883" && code !== "42809" && code !== "42804" && code !== "42846")) return null;
  const types = (await catalogRows(catalog, `SELECT t.typname FROM pg_type t WHERE t.typinput::text LIKE '%${HELD_TYPE_INPUT}%'`)).map((r) => r[0]!);
  const name = types.find((t) => new RegExp(`\\b${t.replace(/[^\w]/g, ".")}\\b`).test(message));
  if (name === undefined || /^function /.test(message) && !/\(.*\)/.test(message)) return null;
  return gapRefusal("held-type-compare", `Mason cannot answer this over a column of the type ${name}: it holds the value's text, and has no operator of the type`,
    "read the value, or its text (x::text); compare, sort or take a field on the source's own columns", text);
}

/**
 * A STATEMENT OF NO TABLE THAT ORDERS TEXT UNDER A COLLATION THAT IS NOT BYTE ORDER (issue 122): the catalog's database
 * is C, so `SELECT 'a' < 'B'` answered there is byte order where the source's libc or ICU says otherwise. Its analysis
 * (under the session's state) says where it orders a collatable value and under which collation (`textOrdering`); an
 * operator or a function counts as ordering by the catalog's own name of it (`<`, `max` …, never `=` or `count`), and
 * the resolver says whether that collation is byte order. "order": the statement is planned for the synced data, made
 * and refused like any other. A statement the analysis refuses stays the catalog's, which raises Postgres's own error.
 * "case" (issue 406): it calls upper, lower or initcap of text, under any collation (the catalog maps case by its own
 * C.UTF-8's rules, never the source's ctype): the synced data's where its RUN answers the statement, which the caller
 * decides (src/api/postgres/server.ts `answersCase`), since what the catalog answered before is kept where the synced
 * data's plan or run fails.
 */
export async function ordersText(o: { catalog: (bytes: Uint8Array) => Promise<Uint8Array>; text: string; paramOids: readonly number[]; under: SessionState; collations: CollationResolver; bindable: boolean }): Promise<"order" | "case" | null> {
  const analysis = await analyze(o.catalog, o.text, o.paramOids, o.under);
  if ("refused" in analysis) return null;
  // the analysis as the session runs the statement: a simple Query binds no parameter, so one naming `$1` is Postgres's
  // 42P02, which the catalog answers (the analysis above is a Parse's, which would infer its type)
  if (!o.bindable && analysis.params.length > 0) return null;
  const oids = collationOids(analysis.tree);
  if (oids.size === 0) return null;
  let resolved: StatementCollations;
  // (a collation the source lacks, or one Mason cannot follow: the synced data's plan refuses it by name, never the
  // catalog's byte order; a nondeterministic one wherever it is named, equality and GROUP BY included)
  try { resolved = await o.collations.prepare((sql) => catalogRows(o.catalog, sql), oids); }
  catch (e) { if (e instanceof Unrewritable) return "order"; throw e; }
  // a statement of no table that holds a numeric (a literal such as 1.5 included) stays the catalog's, which computes it exactly, its text in byte
  // order and its case as before (Mason gap fromless-numeric-text-order): the synced data holds a VALUES list's numeric
  // otherwise than Postgres (issue 342's class), and the catalog answered it right
  if ([...analysis.types.values()].some((ts) => ts.some((t) => t.type === NUMERIC || t.type === NUMERIC_ARRAY))) return null;
  const ordering = (coll: number): boolean => {
    try { const c = resolved.resolve(coll); return c !== null && c.kind !== "bytes"; }
    catch (e) { if (e instanceof Unrewritable) return true; throw e; }
  };
  const { orders, operators, functions, calls } = textOrdering(analysis.tree);
  if ([...orders].some(ordering)) return "order";
  const ops = [...operators].filter(([, cs]) => [...cs].some(ordering)).map(([oid]) => oid);
  const fns = [...functions].filter(([, cs]) => [...cs].some(ordering)).map(([oid]) => oid);
  const cased = [...calls.keys()];
  if (ops.length + fns.length + cased.length === 0) return null;
  const named = (await catalogRows(o.catalog, [
    ...(ops.length > 0 ? [`SELECT 'order' FROM pg_catalog.pg_operator WHERE oid IN (${ops.join(", ")}) AND oprname IN ('<', '>', '<=', '>=')`] : []),
    ...(fns.length > 0 ? [`SELECT 'order' FROM pg_catalog.pg_proc WHERE oid IN (${fns.join(", ")}) AND proname IN ('min', 'max')`] : []),
    ...(cased.length > 0 ? [`SELECT 'case' FROM pg_catalog.pg_proc WHERE oid IN (${cased.join(", ")}) AND proname IN ('upper', 'lower', 'initcap') AND pronamespace = 'pg_catalog'::regnamespace`] : [])].join(" UNION ALL "))).map((r) => r[0]);
  if (named.includes("order")) return "order";
  // a case mapping alone moves only a statement of text (and the booleans and integers text answers: a comparison, a
  // length), which the synced data computes as the catalog does but for the case; one that also holds a date, a time,
  // a json or a session's value stays the catalog's, as before, which answers what the synced data may refuse
  // (`lower('now')::timestamptz`, a relative time word; Mason gap fromless-numeric-text-order)
  if (!named.includes("case")) return null;
  if (![...analysis.types.values()].every((ts) => ts.every((t) => CASE_ROUTED_TYPES.has(t.type)))) return null;
  // and only one whose every value is its own arguments' (review r2 of PR 568, fromless-case-route-run-success-read-as-
  // sameness): a value of the server or the session (`version()`, `format_type(…)`, `current_database()`,
  // `current_user`) the synced data answers with ITS OWN, so a run that succeeds says nothing of it. Postgres's analysis
  // says which: a session keyword or sequence (`functionsCalled`), and a function it does not call immutable
  // (pg_proc.provolatile: pg_catalog.version() and format_type() are stable); such a statement stays the
  // catalog's, which answers it as this session's, as before (Mason gap fromless-numeric-text-order)
  const called = functionsCalled(analysis.tree);
  if (called.session || called.oids.has(0)) return null;
  const unpure = await catalogRows(o.catalog, `SELECT 1 FROM pg_catalog.pg_proc WHERE oid IN (${[...called.oids].join(", ")}) AND provolatile <> 'i' LIMIT 1`);
  return unpure.length === 0 ? "case" : null;
}

const NUMERIC = 1700, NUMERIC_ARRAY = 1231;
/** the types a statement of no table that maps case may hold and still be the synced data's: text's, an unknown
 *  literal's, a name's, a boolean's, an integer's and a text array's */
const CASE_ROUTED_TYPES = new Set([25, 1043, 1042, 705, 19, 16, 21, 23, 20, 1009, 1015]);

/** a rewrite's refusal as the statement's: a gap says its id (docs/SQL-SUPPORT.md); Postgres's own refusal is its
 *  SQLSTATE, and no gap */
function unrewritableError(e: Unrewritable, text: string): StatementError {
  return typeof e.gap === "string" ? gapRefusal(e.gap, e.message, e.hint, text)
    : new StatementError({ code: e.gap.postgres, message: e.message, ...(e.hint !== "" ? { hint: e.hint } : {}) }, text);
}

/** the functions that read a held value's position, not its value: its type, a count, an array's shape and rows */
const HELD_READERS = new Set(["1619", "2147", "2803", "3179", "2176", "2091", "2092", "2331", "2334", "730", "2922"]);

/** What a statement does with a value the copy holds as its text that the text cannot answer as the type would: an
 *  operator but `=` and `<>` of a type whose equal values have one text, a function, a cast to another type. */
async function heldRefusal(catalog: Parameters<typeof catalogRows>[0], tree: TreeValue, text: string): Promise<StatementError | null> {
  const uses = heldUses(tree).filter((u) => !(u.kind === "function" && HELD_READERS.has(u.oid)));
  if (uses.length === 0) return null;
  const ops = uses.filter((u) => u.kind === "operator");
  const equality = new Set(ops.length === 0 ? [] : (await catalogRows(catalog, `SELECT oid::text FROM pg_operator WHERE oid IN (${ops.map((u) => Number(u.oid)).join(", ")}) AND oprname IN ('=', '<>')`)).map((r) => r[0]!));
  const bad = uses.find((u) => !(u.kind === "operator" && equality.has(u.oid) && heldType(u.type)?.textEqual === true && heldType(u.type)?.literal === true && !isHeldArray(u.type)));
  if (bad === undefined) return null;
  return gapRefusal("held-type-compare", `Mason cannot answer this over a value of the type ${heldName(bad.type)}: it holds the value's text, and this needs the type's own value`,
    "read the value, or its text (x::text); = and GROUP BY are answered where equal values have one text", text);
}

/** The relations of Postgres's own catalog a statement reads (`FIRST_USER_OID`: every one initdb made, pg_catalog's and
 *  information_schema's), named, refused by the gap `catalog-beside-synced`; null when it reads none. A statement of the
 *  catalog alone never reaches a plan (src/api/postgres/translate.ts sends it to the catalog Postgres) */
async function catalogReadRefusal(catalog: Parameters<typeof catalogRows>[0], tree: TreeValue, text: string): Promise<StatementError | null> {
  const relids = analysedRelations(tree).filter((r) => r < FIRST_USER_OID);
  if (relids.length === 0) return null;
  const names = (await catalogRows(catalog, `SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ` +
    `WHERE c.oid IN (${relids.join(", ")}) ORDER BY 1`)).map(([name]) => name!);
  const named = names.length === 0 ? "a table of Postgres's catalog" : names.join(", ");
  return gapRefusal("catalog-beside-synced", `Mason cannot answer a query that reads ${named} together with the synced data`,
    "query the catalog in a statement of its own, and the synced tables in another; to look a table up in the catalog, name it in a string (WHERE c.relname = 'orders')", text);
}

/** A statement's plan. `wireBound`: its rows are bounded by a row count an Execute sets on the wire, which its SQL
 *  does not say (src/duck/rewrite.ts markBounds; the listener asks for it where PlannedSql.unboundedLateral says so).
 *  `grants`: the session's role (src/duck/grants.ts), held after the analysis; null for a session with no role where
 *  roles exist (the plan still names its reads, for an Execute under a role given later); undefined with no roles at all.
 *  `walls`: `text` is the statement with its filtered reads in place (expandRowFilters), each of which the wall ends */
export async function planDuck(options: PlanOptions): Promise<DuckPlan> {
  const { catalog, text, stmt, base, paramOids, searchPath, timeZone, dateStyle = "ISO, MDY", collations: resolver, verified, userTypes = new Map<string, number>(), copies = () => [],
    depth = 0, kept = null, wireBound = false, boundPaths = new Map<number, string>(), grants, walls = null, relations, outputs = false, numbers = true, forms = CATALOG_FORMS } = options;
  const started = performance.now();
  const under: SessionState = { searchPath, timeZone, dateStyle };
  const analysis = await analyze(catalog, text, paramOids, under);
  if ("refused" in analysis) {
    const f = analysis.refused;
    // a table the catalog does not hold: where its copy is, or the `mason add` away
    const missing = f.C === "42P01" ? /^relation "([^"]+)" does not exist$/.exec(f.M ?? "")?.[1] : undefined;
    // a generated table not built yet (src/duck/generated.ts): by name, and what it is doing
    const unbuilt = missing === undefined ? undefined : copies().find((c) => c.kept?.by === "generated" && c.phase !== "copied" && (c.source === missing || c.source === `public.${missing}`));
    if (unbuilt?.kept?.by === "generated") throw gapRefusal("generated-not-built", `the generated table ${unbuilt.source} is not built yet: ${unbuilt.kept.text}`, "mason status says how far it is", text);
    const hint = missing !== undefined ? missingRelationHint(missing, copies()) : f.H;
    const made = await madeTypeRefusal(catalog, f.C, f.M, text);
    if (made !== null) throw made;
    throw new StatementError({ code: f.C ?? "XX000", message: f.M ?? "Postgres refused the statement", ...(f.D ? { detail: f.D } : {}), ...(hint ? { hint } : {}),
      ...(f.P ? { position: Number(f.P) } : {}) }, text);
  }
  // A READ OF POSTGRES'S CATALOG (issue 1095): the synced data holds no pg_catalog or information_schema, only an
  // imitation of its own that answered other rows, so a statement that reads one beside a synced table is refused by
  // name. Every relation it reads is in the analysed tree's range tables, at every depth (a join, a sublink, a WITH
  // query, a LATERAL, a set operation's arm); a view's definition is analysed when its expansion is planned below
  const catalogRead = await catalogReadRefusal(catalog, analysis.tree, text);
  if (catalogRead !== null) throw catalogRead;
  // A VIEW is answered as Postgres answers it, by its definition in its place (src/duck/views.ts): the statement so
  // written is planned from the start, its parameters typed as this one's were. Its errors are the expanded text's, so
  // they carry no position into this one
  const expanded = await expandViews(catalog, stmt, analysis, under);
  if (expanded !== null) {
    if (depth >= MAX_VIEW_DEPTH) throw viewRefused(`Mason cannot yet answer views read through more than ${MAX_VIEW_DEPTH} other views`, "read the tables the views read");
    try { return await planDuck({ ...options, text: expanded.text, stmt: expanded.stmt, base: 0, paramOids: analysis.params, depth: depth + 1 }); }
    catch (e) {
      if (!(e instanceof StatementError)) throw e;
      const { position: _p, ...fields } = e.fields;
      throw new StatementError(fields, text, e.gap);
    }
  }
  const held = await heldRefusal(catalog, analysis.tree, text);
  if (held !== null) throw held;
  // THE ROLE (src/duck/grants.ts): the tables and columns Postgres's analysis says the statement reads, held to the
  // session's role — after Postgres's own refusal and the views' expansion (the check sees the tables a view reads),
  // before the rewrite (a role's refusal before a Mason gap's). The reads stay on the plan: an Execute under a role
  // given or taken since the Parse is held to them again (src/api/postgres/server.ts)
  const reads = grants === undefined ? undefined : await enforceGrants(catalog, analysis.tree, grants);
  // THE ROLE'S ROWS (src/duck/row-filter.ts): every read of a table the role filters becomes its filtered read, and that
  // statement is planned from the start — analysed by Postgres, rewritten and verified as any other (one grammar), held
  // to nothing more (the grants were held above, on the statement as written: a filter may read a column the role
  // may not, as a policy may on Postgres). Its errors are the expanded text's, so they carry no position into this one
  if (grants?.rows !== undefined && grants.rows.size > 0) {
    const filtered = await expandRowFilters(catalog, stmt, analysis, under, grants.rows);
    if (filtered !== null) {
      let inner: DuckPlan;
      try { inner = await planDuck({ ...options, text: filtered.text, stmt: filtered.stmt, base: 0, paramOids: analysis.params, depth: depth + 1, grants: undefined, walls: filtered.walls }); }
      catch (e) {
        if (!(e instanceof StatementError)) throw e;
        // a data exception may be a bound value's, not the statement's: `--set tenant=abc` on an integer
        const bad = e.fields.code.startsWith("22") && e.gap === null ? await attributeRefused(catalog, grants.rows, filtered.tables) : null;
        if (bad !== null) {
          const user = JSON.stringify(grants.rowsUser ?? "");
          throw new StatementError({ code: "42501", message: `permission denied: the user ${user} has a value for the attribute ${bad.name} that is not of type ${bad.type}, which the role ${grants.name} filters rows by`,
            detail: `${bad.at} reads :${bad.name} as ${bad.type} (${bad.where}): ${bad.problem}`,
            hint: `mason user remove ${grants.rowsUser ?? "<user>"} && mason user add ${grants.rowsUser ?? "<user>"} --role ${grants.name} --set ${bad.name}=<a value of type ${bad.type}>` }, text);
        }
        // the statement as written passed this check above, so what fails it is the table being a subquery (carryKeyDependency)
        if (e.fields.code === "42803" || /could not identify an equality operator/.test(e.fields.message)) {
          throw gapRefusal("roles", `Mason cannot yet answer a GROUP BY of a key of a table its role filters here: ${e.fields.message}`,
            "name each column it reads in the GROUP BY, or read it in an aggregate", text);
        }
        const { position: _p, ...fields } = e.fields;
        throw new StatementError(fields, text, e.gap);
      }
      const rowFilters = filtered.tables.map((t) => ({ table: t, words: `filtered by the role ${grants.name}: ${grants.rows!.get(t)!.words}` }));
      return { ...inner, ...(reads !== undefined ? { reads } : {}), rowFilters };
    }
  }
  // a TABLESAMPLE: after the role's refusals (a filtered table's is the role's), before the rewrite and the allowlist
  const sample = sampleRefusal(analysis.tree, stmt, text);
  if (sample !== null) throw sample;
  // the catalog's own OIDs for the types a database made (citext, an enum): the rewrite knows a few by name. The wire
  // sends the analysis's OID as it is, the catalog's, never the source's (issue 861): a client that looks it up in pg_type
  // or sends it back as a parameter's type reads the type itself
  let resolved = resolvedKeys(analysis.tree);
  const catalogTypes = new Map<number, string>();
  // every type that holds a citext anywhere in its structure (`CITEXT_HELD`): the rewrite refuses one where it would
  // compare it by bytes (rewrite.ts `holdsCitext`)
  const citextHeld = new Set<number>();
  const enumLabels = new Map<number, string[]>(), enumArrays = new Map<number, number>();
  const enums: EnumTypes = { labels: enumLabels, arrays: enumArrays };
  const fields = analysis.fields === null ? null : analysis.fields.map((f) => ({ ...f }));
  // a table's row type (a whole row, `SELECT t FROM t`): its columns, which the rewrite writes the row from, by its name
  // (`rowtype:<schema>.<table>`), which says whether it is the source's whole row (`userTypes`); the wire sends its OID
  const rowTypes = new Map<number, RowColumn[]>();
  const used = new Set([...analysis.types.values()].flat().map((t) => t.type).filter((o) => o >= 16384));
  if ([...resolved].some((k) => /\bu\d+/.test(k)) || fields?.some((f) => f.oid >= 16384) || used.size > 0) {
    for (const [oid, name] of await catalogRows(catalog, "SELECT oid::text, typname FROM pg_type WHERE oid >= 16384 AND typtype IN ('b', 'd', 'e')")) catalogTypes.set(Number(oid), name!);
    for (const [oid] of await catalogRows(catalog, CITEXT_HELD)) citextHeld.add(Number(oid));
    // an enum's labels in their declared order, by its OID and its array type's: DuckDB is handed each value as its ENUM
    for (const [oid, array, label] of await catalogRows(catalog, "SELECT t.oid::text, t.typarray::text, e.enumlabel FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid ORDER BY t.oid, e.enumsortorder")) {
      const labels = enumLabels.get(Number(oid)) ?? [];
      labels.push(label!);
      enumLabels.set(Number(oid), labels);
      if (Number(array) > 0) enumArrays.set(Number(array), Number(oid));
    }
    for (const [oid, name] of await catalogRows(catalog, "SELECT t.oid::text, 'rowtype:' || n.nspname || '.' || t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace WHERE t.oid >= 16384 AND t.typtype = 'c'")) {
      catalogTypes.set(Number(oid), name!);
      if (!used.has(Number(oid))) continue;
      const columns = await catalogRows(catalog, `SELECT a.attname, a.atttypid::text, a.atttypmod::text, a.attcollation::text, a.attnum::text FROM pg_attribute a JOIN pg_type t ON t.typrelid = a.attrelid WHERE t.oid = ${Number(oid)} AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`);
      rowTypes.set(Number(oid), columns.map(([n, type, typmod, collation, attno]) => ({ name: n!, type: Number(type), typmod: Number(typmod), collation: Number(collation ?? 0), attno: Number(attno) })));
    }
    resolved = await nameUserKeys((sql) => catalogRows(catalog, sql), resolved);
  }
  // pg_typeof of a type a database made, as Postgres names it: its regtype under the session's search_path
  // (`other.level` where its schema is not on the path, `mood[]`), asked of the catalog only where the statement calls it
  const typeNames = new Map<number, string>();
  // (every made type the catalog holds, as the rewrite knows them, and every one the analysis typed: an expression of one,
  // `ca[1]` of a citext[], is typed where no node of the analysis says so)
  const made = new Set([...catalogTypes.keys(), ...used]);
  if (made.size > 0 && functionsCalled(analysis.tree).oids.has(PG_TYPEOF)) {
    for (const [oid, name] of await catalogRows(catalog, `${sessionSetSql(under)}; SELECT oid::text, oid::regtype::text FROM pg_catalog.pg_type WHERE oid IN (${[...made].join(", ")}); ${CATALOG_BASE_SQL}`)) {
      typeNames.set(Number(oid), name!);
    }
  }
  let tree, withTies, exact, clock, jsonReads, unboundedLateral, pathParams: number[], wholeNumericArrays: number[], numberedReads: NumberedRead[];
  // a table's row the source has otherwise (copied in part: no source OID for it) is not the source's row
  const sourceRows = new Map([...rowTypes].filter(([oid]) => userTypes.has(catalogTypes.get(oid) ?? "")));
  // IS [NOT] NULL of a composite reads its fields (a row of NULLs IS NULL), which the copy's text does not
  if (used.size > 0) {
    const rows = await catalogRows(catalog, `SELECT oid::text FROM pg_type WHERE typinput::text LIKE '${HELD_ROW_INPUT}%'`);
    if (rows.length > 0 && nullTested(analysis.tree, new Set(rows.map((r) => Number(r[0]))))) {
      throw gapRefusal("held-type-compare", "IS [NOT] NULL of a composite column is not supported by Mason: it holds the value's text, and Postgres reads each of its fields",
        "read x::text, or the source's own columns", text);
    }
  }
  // the stored JSON paths the statement's JSON reads may be answered from (src/duck/kept-route.ts)
  const lookup = kept === null ? null : await keptLookup(catalog, analysis.types, kept);
  // the plain numerics it reads whose own scales their copy holds (src/duck/scale-column.ts); not a generated table's run
  // (`outputs`), whose stored column holds the engine's DECIMAL as a copy of the column does, no scale beside it
  const scales = outputs ? null : await scaleLookup(catalog, analysis.types, userTypes);
  // the references whose hidden integer keys a join may read (src/duck/reference-keys.ts); never a generated table's run,
  // which is not a wire statement's run and has no check before it (src/duck/store.ts `numbersHold`)
  const numbered = !numbers || outputs || (relations !== undefined && relations.size > 0) ? null : await numberedLookup(catalog, analysis.types, userTypes);
  // the timestamptz columns it reads whose 15-minute buckets their copy holds (src/duck/bucket-column.ts); not a
  // generated table's run, whose stored columns hold none
  const buckets = outputs ? null : await bucketLookup(catalog, analysis.types, userTypes, copies());
  const keyCounts = await distinctKeys(catalog, analysis.tree);
  const keysOfRows = await rowKeys(catalog, analysis.tree);
  const extended = await extendedRows(catalog, analysis.tree);
  // WHAT EACH COLLATION OF THE ANALYSIS MEANS (src/duck/collation.ts), resolved before the rewrite reads any: a libc
  // order not read yet is read here, before the plan is made; a collation the source lacks or Mason cannot follow refused
  let collations: StatementCollations;
  try { collations = await resolver.prepare((sql) => catalogRows(catalog, sql), collationOids(analysis.tree)); }
  catch (e) { throw e instanceof Unrewritable ? unrewritableError(e, text) : e; }
  // THE NAMES MASON INVENTS FOR THE STATEMENT (src/duck/own-names.ts): each begins with a prefix none of its names holds,
  // its columns read by a `*` included, whichever module writes it (the rewrite, the late select list, the libc bounds)
  const own = ownPrefix([stmt, analysis.tree], walls?.written ?? []);
  const analysed = performance.now();
  const rewritten = (l = lookup, sc = scales, bu = buckets, nb = numbered): ReturnType<typeof rewrite> => rewrite({ stmt: stmt as unknown as Record<string, Record<string, unknown>>, base, analysis, collations, userTypes: catalogTypes, citextHeld, typeNames, rowTypes: sourceRows, timeZone, dateStyle, enums, kept: l, wireBound, keyCounts, boundPaths, scales: sc, buckets: bu, numbered: nb, own, rows: copiedRows(copies(), searchSchemas(searchPath)), forms, rowKeys: keysOfRows, extended });
  try {
    ({ tree, withTies, exact, clock, jsonReads, unboundedLateral, pathParams, wholeNumericArrays, numbers: numberedReads } = rewritten());
    // the oracle's (`eager`): every read stored before the plan is made, and the plan made again over them
    if (kept?.keepNow != null && lookup !== null && jsonReads.some((r) => kept.ready(r) === null)) {
      await kept.keepNow(jsonReads);
      ({ tree, withTies, exact, clock, jsonReads, unboundedLateral, pathParams, wholeNumericArrays, numbers: numberedReads } = rewritten());
    }
    // a statement that lists a copy's columns without naming them reads none from a stored column (hideKept): made
    // again with every read its call, the reads still recorded
    // (and none from a plain numeric's hidden scale column, which that view does not list: its values print with the
    // column's one scale there, `mixed-scale-numeric`; nor from a timestamptz's hidden bucket, its GROUP BY as before)
    // (nor a reference's hidden integer key, which that view does not list either: its joins read the keys)
    if ((lookup !== null || scales !== null || buckets !== null || numberedReads.length > 0) && exposes(tree)) {
      ({ tree, withTies, exact, clock, jsonReads, unboundedLateral, pathParams, wholeNumericArrays, numbers: numberedReads } = rewritten(lookup === null ? null : { at: (relid, attno) => lookup.at(relid, attno), ready: () => null }, null, null, null));
    }
  }
  catch (e) {
    if (e instanceof Unrewritable) throw unrewritableError(e, text);
    throw e;
  }
  // a statement that lists a copy's columns without naming them reads its visible ones (src/duck/kept-route.ts); before
  // the late select list, which then reads the columns this leaves
  // (a copy holding a plain numeric's hidden scale column has that view whether stored JSON paths are on or off)
  const visible = kept !== null ? kept.visible() : scaledTables(userTypes);
  if (visible.size > 0) hideKept(tree, { visible, searchPath: searchSchemas(searchPath) });
  // a sorted, limited select list is computed over the rows the limit keeps (src/duck/late.ts)
  // (a role's walled read it fetches through itself is one more wall: counted, so `wallStatistics` still walls every one)
  const lateWall = walls !== null ? { alias: walls.alias, added: 0 } : null;
  tree = await selectListAfterLimit(tree as Record<string, unknown>, analysis.tree, () => joinKeys(catalog, analysis.tree),
    { volatile: (functions) => volatileFunctions(catalog, functions), wall: lateWall, rows: copiedRows(copies(), searchSchemas(searchPath)), own }) ?? tree;
  // a top N and a min or max under a libc order keyed for their candidates alone (src/duck/libc-bound.ts): after the
  // late select list, whose inner query holds the sort and the limit; a walled read it reads again is one more wall
  tree = await libcBounded(tree as Record<string, unknown>, analysis.tree, { order: (collate) => resolver.libcOrder(collate),
    volatile: (functions) => volatileFunctions(catalog, functions), wall: lateWall, own }) ?? tree;
  // ONLY WHAT THE ORACLE VERIFIED: after the rewrite, so a construct the rewrite refuses by name (with its own way out)
  // says so first
  const keys = [...resolved].sort();
  const unverified = verified === null ? [] : keys.filter((k) => !verified.has(k));
  if (unverified.length > 0) {
    const names = await describeKeys((sql) => catalogRows(catalog, sql), unverified);
    const listed = unverified.map((k) => names.get(k) ?? k);
    throw gapRefusal("unverified",
      `Mason cannot yet answer this statement exactly as Postgres would: it uses ${listed.slice(0, 5).join("; ")}${listed.length > 5 ? ` and ${listed.length - 5} more` : ""}, which Mason has not verified`,
      "write the statement without it (docs/SQL-SUPPORT.md lists what is verified), or report it: a statement Mason has not verified is refused rather than answered differently",
      text, `: ${unverified.join(", ")}`);
  }
  // only a statement with its filtered reads in place: no other statement's text changes, whatever it names its subqueries
  if (walls !== null && wallSwitch.statistics) wallStatistics(tree, { alias: walls.alias, reads: walls.reads + (lateWall?.added ?? 0) });
  // A LOOKUP BY A SCATTERED KEY reads its table's side table (src/duck/key-lookup.ts), on the finished tree: what the rules
  // above wrote of a key's comparison is what it routes. Never a statement whose tables are swapped for others below
  if (relations === undefined || relations.size === 0) {
    const lookups = new Map(copies().flatMap((c) => c.lookup?.column != null && c.phase === "copied" ? [[c.source, { column: c.lookup.column, columns: c.syncedColumns ?? null }] as const] : []));
    // the relations Postgres resolved the statement's names to, by schema and name: a name is held to them
    const relids = lookups.size === 0 ? [] : analysedRelations(analysis.tree);
    const relations = new Set(relids.length === 0 ? [] : (await catalogRows(catalog, `SELECT n.nspname || '.' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ` +
      `WHERE c.oid::int8 IN (${relids.map((r) => Math.trunc(r)).join(", ")})`)).map(([name]) => name!));
    await routeLookups(tree, { lookups, relations, visible: VISIBLE_CATALOG, own, parse: parseSql });
  }
  // on the finished tree, so no rule above meets it; `masonCalls` below does not count it as a function called
  giveTurns(tree);
  if (relations !== undefined && relations.size > 0) swapRelations(tree, relations, searchSchemas(searchPath));
  const sql = printed(tree as Node, text);
  // THE PRINTED TEXT MUST READ BACK AS THE TREE: a printing gap (the deparser drops or respells something) would run
  // another statement than the one Postgres analysed — refused instead, by name
  const back = (await parseSql(sql)).stmts?.[0]?.stmt;
  const difference = back === undefined ? "nothing" : treeDifference(back, tree);
  if (difference !== null) {
    throw new StatementError({ code: "0A000", message: "Mason cannot run this statement exactly: its rewritten form does not read back as itself (a Mason gap: report it, with the statement)",
      detail: `read back: ${difference}; the rewritten SQL: ${sql}` }, text);
  }
  // A JOIN ON NUMBERS: the same statement planned on the keys' own columns beside it, run where a row is not numbered
  // (src/duck/store.ts `numbersHold`)
  const plain = numberedReads.length === 0 ? null : (await planDuck({ ...options, numbers: false })).sql;
  const planned = { text: sql, functions: masonCalls(tree), ...(unboundedLateral ? { unboundedLateral: true } : {}),
    ...(plain !== null ? { numbers: { sides: numberedReads, plain } } : {}),
    ...(pathParams.length > 0 ? { pathParams } : {}), ...(wholeNumericArrays.length > 0 ? { wholeNumericArrays } : {}),
    ...(mayKeepRows(tree) ? {} : { keepsNone: true }) } as unknown as PlannedSql;
  return { sql: planned, params: analysis.params, fields: fields?.map((f) => ({ ...f, size: pgTyplen(f.oid) })) ?? null, withTies, ...(exact.length > 0 ? { exact, own } : {}), resolved: keys, argumentTypes: argumentTypes(analysis.tree), ...(outputs ? { outputs: outputExpressions(analysis.tree) ?? [] } : {}),
    ...(Object.keys(clock).length > 0 ? { clock } : {}), ...(jsonReads.length > 0 ? { jsonReads: jsonReads.map(readKey) } : {}), ...(reads !== undefined ? { reads } : {}),
    timing: { analysisMs: analysed - started, rewriteMs: performance.now() - analysed } };
}
