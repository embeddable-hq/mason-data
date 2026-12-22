/**
 * NAMING THE PUBLICATION, FROM THE WEB PAGE OR `mason publication` (issue 1247). Where Mason cannot make its own
 * publication (a read replica takes no CREATE PUBLICATION, and only a table's owner may add it to one), Live needs one
 * the tables' owner made, named by `publication: <name>` at the top of the sources file. The page and the command share
 * this module, so both offer, check and write the same:
 *
 * - `readPublications`: the database's publications, read-only (`pg_publication`, `pg_publication_tables`), each with
 *   whether it is FOR ALL TABLES or how many of the added tables it carries, and whether it publishes every change;
 * - `checkPublication`: one name checked as the run checks a named publication (src/duck/publication.ts
 *   `namedPublicationVerdict`, the one verifier): what it carries of the added tables, each table it lacks with its
 *   `ALTER PUBLICATION … ADD TABLE`, or the `CREATE PUBLICATION` for one that does not exist. Those statements are that
 *   module's own "Expected" block, never written a second way;
 * - `namingRefusal`: whether the name may be written here. A file whose `publication:` reads a variable (`${NAME}`), or
 *   that names none while PG_PUBLICATION is set, is left as it is: the variable is changed where Mason runs;
 * - `publicationNameProblem`: a name typed is untrusted, and held to what the sources file reads as a publication's name;
 * - `switchPrice`: what reading another publication costs a run that streams already (`staleReplication`).
 *
 * The write itself is the sources file's one writer's (src/cli/source-edit.ts `setPublication`). Nothing here writes to
 * the database.
 */
import type { PgConnection } from "../cdc/pg-wire.ts";
import type { SourceTable } from "./preflight.ts";
import { PG_NAME_BYTES, projectReplication, staleReplication, type ProjectReplication } from "./replication-mode.ts";
import { unreplicable } from "./source-check.ts";
import { copiedColumns, entryName, replicatedEntries, type SourceFile } from "./sources.ts";
import { gapProblem, gapStatements, namedPublicationVerdict, readNamedPublication, type CopiedTable } from "../duck/publication.ts";
import { LIVE_CHECKS_TIMEOUT_MS } from "./sync-choice.ts";
import { withLocalSettings } from "../lib/local-settings.ts";

/** `work` over `pg` with each statement held to `LIVE_CHECKS_TIMEOUT_MS`, LOCAL to one read-only transaction around it
 *  (`withLocalSettings`), never a session SET a pooler would hand on (issue 930), as Live's checks are read. The caller
 *  closes the connection after. */
export function boundedRead<T>(pg: PgConnection, work: (pg: PgConnection) => Promise<T>, log: (m: string) => void): Promise<T> {
  return withLocalSettings({ query: (sql) => pg.query(sql), settings: [["statement_timeout", LIVE_CHECKS_TIMEOUT_MS]], work: () => work(pg), answers: () => !pg.closed, log });
}

/** One publication on the database, as the offer lists it. */
export interface SourcePublication {
  name: string;
  /** `FOR ALL TABLES`: it carries every table, the added ones included */
  allTables: boolean;
  /** which changes it publishes, of insert, update, delete, truncate */
  publish: string[];
  /** it publishes insert, update and delete, which the stream needs */
  publishesChanges: boolean;
  /** the added tables it carries (`schema.table`) */
  carries: string[];
}

const lit = (s: string): string => "'" + s.replace(/'/g, "''") + "'";

/** The one catalog statement of `readPublications`: every publication, and which of `tables` it carries. Read-only. */
export function publicationsQuery(tables: readonly string[]): string {
  const names = tables.length ? tables.map(lit).join(", ") : "NULL";
  return `SELECT coalesce(json_agg(json_build_object(
  'name', p.pubname, 'all_tables', p.puballtables,
  'publish', to_json(array_remove(ARRAY[CASE WHEN p.pubinsert THEN 'insert' END, CASE WHEN p.pubupdate THEN 'update' END,
    CASE WHEN p.pubdelete THEN 'delete' END, CASE WHEN p.pubtruncate THEN 'truncate' END], NULL)),
  'carries', (SELECT coalesce(json_agg(pt.schemaname || '.' || pt.tablename ORDER BY pt.schemaname, pt.tablename), '[]'::json)
    FROM pg_publication_tables pt WHERE pt.pubname = p.pubname AND pt.schemaname || '.' || pt.tablename IN (${names}))
) ORDER BY p.pubname), '[]'::json)::text FROM pg_publication p`;
}

/** THE DATABASE'S PUBLICATIONS, in one read-only statement of the catalog, each with what it carries of `tables`.
 *  Mason's own (`own`), which it makes and alters itself, is not one to name. */
export async function readPublications(pg: PgConnection, tables: readonly string[], own: string): Promise<SourcePublication[]> {
  const text = (await pg.query(publicationsQuery(tables))).rows[0]?.[0];
  if (typeof text !== "string") throw new Error("the read of the database's publications answered no value");
  const rows = JSON.parse(text) as Array<{ name: string; all_tables: boolean; publish: string[]; carries: string[] }>;
  return rows.filter((r) => r.name !== own).map((r) => ({ name: r.name, allTables: r.all_tables === true, publish: r.publish,
    publishesChanges: ["insert", "update", "delete"].every((k) => r.publish.includes(k)), carries: r.all_tables === true ? [...tables] : r.carries }));
}

/**
 * WHAT IS WRONG WITH A PUBLICATION'S NAME TYPED, or null. The rules are the sources file's (src/cli/sources.ts: a name
 * with no `$`, nothing around it) and Postgres's (at most 63 bytes: a longer name is cut short, so it would name another
 * publication). Mason's own name is refused: named, Mason would read it as one it made and alter it.
 */
export function publicationNameProblem(name: string, own: string): string | null {
  if (name.trim() === "") return "name the publication: its name is empty";
  if (name !== name.trim()) return "a publication's name has no space before or after it";
  // a control character or a line break is never part of a name a person means, and would break the file's line
  if (/[\u0000-\u001f\u007f]/.test(name)) return "a publication's name holds no control character or line break";
  // a backslash is an escape in a SQL literal on a database with standard_conforming_strings off, where the checks'
  // quoting would end the literal early (the review of PR 1248)
  if (name.includes("\\")) return `${JSON.stringify(name)} holds a backslash, which Mason does not take in a publication's name`;
  if (name.includes("$")) return `${JSON.stringify(name)} holds a $: the sources file reads \${NAME} as a variable, so a publication's name has none`;
  if (Buffer.byteLength(name, "utf8") > PG_NAME_BYTES) return `${JSON.stringify(name.slice(0, 80))} is longer than ${PG_NAME_BYTES} bytes, the most a name in Postgres can be`;
  if (name === own) return `${name} is the name of Mason's own publication, which Mason makes itself where it can. Name one the tables' owner made`;
  return null;
}

/** Why the name may not be written here, or null: the publication is read from a variable, so the variable is what
 *  changes. Said the same by the page and `mason publication`. */
export function namingRefusal(file: Pick<SourceFile, "publication">, env: Readonly<Record<string, string | undefined>>): { message: string; fix: string } | null {
  const p = file.publication;
  if (p !== null && "env" in p) {
    return { message: `the sources file reads the publication's name from the variable ${p.env} (publication: \${${p.env}}), so Mason leaves that line as it is`,
      fix: `set ${p.env} to the publication's name where Mason runs (.env, .env.local or its environment), then restart Mason` };
  }
  if (p === null && env.PG_PUBLICATION) {
    return { message: "the variable PG_PUBLICATION names the publication where Mason runs, so Mason does not name another in the sources file",
      fix: "set PG_PUBLICATION to the publication's name where Mason runs, then restart Mason" };
  }
  return null;
}

/** The added tables a publication must carry: every entry of the file the catalog has and logical replication can
 *  carry (a primary key, not REPLICA IDENTITY NOTHING), with the columns its entry syncs. */
export function publishedTables(file: Pick<SourceFile, "tables">, catalog: readonly SourceTable[]): CopiedTable[] {
  return file.tables.flatMap((e) => {
    const t = catalog.find((x) => x.source === e.table);
    if (t === undefined || unreplicable(t)) return [];
    const keep = new Set(copiedColumns(t, e));
    return [{ source: t.source, columns: t.columns.filter((c) => keep.has(c.name)) }];
  });
}

/** One name checked against the added tables. */
export interface PublicationCheck {
  name: string;
  exists: boolean;
  /** it cannot be read through at all (it does not exist, or does not publish every insert, update and delete): what
   *  is wrong, and what its owner runs (the CREATE PUBLICATION for one that does not exist), or null */
  refused: { problem: string; sql: string | null } | null;
  /** the added tables it carries, and every column each syncs */
  carries: string[];
  /** each added table it lacks, what it lacks, and what its owner runs (`ALTER PUBLICATION … ADD TABLE …`) */
  lacks: Array<{ table: string; problem: string; sql: string | null }>;
}

/**
 * A PUBLICATION'S NAME CHECKED AS THE RUN CHECKS IT (src/duck/publication.ts, the one verifier): two read-only catalog
 * statements. A name that does not exist answers the CREATE PUBLICATION its owner runs for the added tables.
 */
export async function checkPublication(pg: PgConnection, name: string, tables: readonly CopiedTable[]): Promise<PublicationCheck> {
  const described = await readNamedPublication(pg, name, tables);
  const v = namedPublicationVerdict(described, tables);
  if (v.refused !== null) return { name, exists: described.publication.exists, refused: { problem: gapProblem(v.refused), sql: tables.length ? gapStatements(v.refused) : null }, carries: [], lacks: [] };
  const lacks = [...v.tables].sort(([a], [b]) => a.localeCompare(b)).map(([table, gap]) => ({ table, problem: gapProblem(gap), sql: gapStatements(gap) }));
  return { name, exists: true, refused: null, carries: tables.map((t) => t.source).filter((t) => !v.tables.has(t)), lacks };
}

/** A name for a publication not made yet, to offer with its CREATE statement: `mason_<source>`, never Mason's own name
 *  nor one the database has. */
export function suggestedName(source: string, own: string, taken: readonly string[]): string {
  const base = `mason_${source}`.toLowerCase().replace(/[^a-z0-9_]/g, "_").slice(0, PG_NAME_BYTES - 3);
  for (let i = 1; ; i++) {
    const n = i === 1 ? base : `${base}_${i}`;
    if (n !== own && !taken.includes(n)) return n;
  }
}

/** What reading another publication costs, said before it is saved. */
export interface SwitchPrice {
  /** why the slot is made again (`staleReplication`'s words) */
  why: string;
  /** each table whose sync is replication: read once whole to catch it up, with its size as the catalog says it */
  tables: Array<{ table: string; rows: number | null; bytes: number | null }>;
}

/**
 * WHAT NAMING `next` COSTS when the slot was made under another publication (`was`: the run's, or what a stopped
 * project recorded): the slot is dropped and made again, and each replicated table caught up by one poll, a read of it
 * whole on the database (`staleReplication`, the start's own rule). Null when no slot reads another publication.
 */
export function switchPrice(was: ProjectReplication | null, next: string, project: string, file: SourceFile, catalog: readonly SourceTable[]): SwitchPrice | null {
  if (was === null) return null;
  const stale = staleReplication(was, projectReplication(project, file.name, next));
  if (stale === null) return null;
  return { why: stale.why, tables: replicatedEntries(file).map((e) => { const t = catalog.find((x) => x.source === e.table); return { table: entryName(e.table), rows: t?.rows ?? null, bytes: t?.bytes ?? null }; }) };
}

/** What the page and the command offer: the publications to choose from, and what to create one with. */
export interface PublicationOffer {
  /** the sources file, absolute */
  file: string;
  /** the publication named now, and where (the file, or PG_PUBLICATION), or null: Mason's own */
  now: { name: string; from: "file" | "env" } | null;
  /** whether the name may be written here, or why not and what to change */
  naming: { allowed: true } | { allowed: false; message: string; fix: string };
  /** the added tables a publication must carry (`schema.table`) */
  tables: string[];
  publications: SourcePublication[];
  /** a name for one not made yet, and the CREATE PUBLICATION its owner runs, on the primary (null: no table to carry) */
  create: { name: string; sql: string | null };
}

/** The offer, read over one connection (`pg`): the publications, then the CREATE statement for a name not taken. */
export async function readOffer(pg: PgConnection, o: { file: SourceFile; project: string; catalog: readonly SourceTable[]; now: PublicationOffer["now"];
  env: Readonly<Record<string, string | undefined>> }): Promise<PublicationOffer> {
  const own = projectReplication(o.project, o.file.name, null).publication;
  const tables = publishedTables(o.file, o.catalog);
  const publications = await readPublications(pg, tables.map((t) => t.source), own);
  const name = suggestedName(o.file.name, own, publications.map((p) => p.name));
  const created = await checkPublication(pg, name, tables);
  const refused = namingRefusal(o.file, o.env);
  return { file: o.file.file, now: o.now, naming: refused === null ? { allowed: true } : { allowed: false, ...refused }, tables: tables.map((t) => t.source), publications,
    create: { name, sql: created.refused?.sql ?? null } };
}

/** Mason's own publication's name for this project's source: refused as a name to write. */
export const ownPublication = (project: string, source: string): string => projectReplication(project, source, null).publication;
