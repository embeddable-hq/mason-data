/**
 * `mason publication [<name>]`: THE PUBLICATION LIVE READS, NAMED FROM THE COMMAND LINE (issue 1247), as the web page
 * names it. Where Mason cannot make its own (a read replica, or tables its database user does not own), a table's
 * `sync: replication` needs a publication the tables' owner made, named by `publication: <name>` at the top of the
 * sources file. With no name it lists the database's publications and the CREATE PUBLICATION for the added tables; with
 * one it writes that line through the one writer of the sources file and checks the publication against the added
 * tables. ONE implementation with the page (src/cli/publication-name.ts): with Mason up the run answers
 * (`/api/publication`) and reads the new publication at once; with it down the command reads the database itself.
 */
import { asFailure, failed, jsonText, parseCommand, withEnd, type CommandSpec, type Failure, type NextStep } from "./command.ts";
import { out as styleOut } from "./style.ts";
import { callRun } from "./control.ts";
import { reach } from "./state.ts";
import { guarded, runFailure, runNext } from "./commands.ts";
import { notAnswering, runState } from "./runs.ts";
import { projectSource, type Project } from "./project.ts";
import { connectSource, maskedUrl, parseSource, readSourceFacts } from "./preflight.ts";
import { namedPublication } from "./replication-mode.ts";
import { shownPath } from "./sources.ts";
import { boundedRead, checkPublication, ownPublication, publishedTables, readOffer, switchPrice, type PublicationCheck, type PublicationOffer, type SwitchPrice } from "./publication-name.ts";
import { Refusal, setPublication, sourceToEdit, type PublicationSet } from "./source-edit.ts";
import { bytesText } from "./replication-checks.ts";

const out = (m: string): void => { process.stdout.write(`${m}\n`); };

export const PUBLICATION_USAGE = `usage: mason publication [<name>] [--json]

  Names the publication that tables set to sync: replication are read through. Mason makes its own where it can. On a
  read replica it can't, and it can't add a table its database user doesn't own. There, the tables' owner makes one on
  the primary, and this names it: publication: <name> at the top of the sources file.

    mason publication                  the database's publications, and the SQL that makes one for the added tables
    mason publication mason_app        name it in the sources file, then check it against the added tables

  --json   as data: its shape is at the end

  The name is checked as the run checks it: every added table it lacks is said with the ALTER PUBLICATION … ADD TABLE
  its owner runs, and one that doesn't exist yet with the CREATE PUBLICATION. The line is written either way, so it can
  name a publication about to be made. Mason never creates, alters or drops a publication it is given.

  A sources file that reads the name from a variable (publication: \${NAME}), or names none while PG_PUBLICATION is
  set, is left as it is: set the variable instead. With Mason running, it reads the new publication at once. Where
  tables already stream through another one, the slot is made again and each of those tables is read once whole: the
  answer says which, with their sizes.

  The --json answer, with no name: { file, now (the publication named now: { name, from (file or env) }, or null:
    Mason's own), naming ({ allowed: true }, or { allowed: false, message, fix }), tables (the added tables a
    publication must carry), publications: [{ name, allTables, publish, publishesChanges, carries }], create ({ name,
    sql }: the CREATE PUBLICATION its owner runs, or sql null with no table to carry), next }
  With a name: { publication, file, already (the file named it so already), check ({ name, exists, refused ({ problem,
    sql } or null), carries, lacks: [{ table, problem, sql }] }), switch ({ why, tables: [{ table, rows, bytes }] }:
    the slot made again and each replicated table read once whole; null when nothing switches), next }
`;

export const PUBLICATION: CommandSpec & { needs: "project" } = {
  needs: "project",
  name: "publication",
  summary: "name the publication replication reads, where Mason can't make its own: mason publication mason_app (alone: the choices)",
  usage: PUBLICATION_USAGE,
  options: { json: { type: "boolean" } },
  json: ["file", "now", "naming", "tables", "publications", "create", "publication", "already", "check", "switch", "next"],
};

/** What writing a name answered: the run's `POST /api/publication`, or the command's own. */
interface Named { saved: PublicationSet; check: PublicationCheck; switch: SwitchPrice | null }

export async function publication(argv: string[]): Promise<number> {
  const f = parseCommand(PUBLICATION, argv);
  if (typeof f === "number") return f;
  const json = f.values.json === true;
  if (f.positionals.length > 1) return failed("publication", { message: `one publication at a time: ${f.positionals.join(" ")}`, code: "usage", usage: PUBLICATION_USAGE }, { json });
  const name = f.positionals[0];
  const where = await reach(PUBLICATION, json);
  if (where === null || where.project === null) return 1;
  if (where.state === "up") {
    const run = where.run;
    return guarded("publication", json, async () => {
      const r = name === undefined ? await callRun(run, "GET", "/api/publication") : await callRun(run, "POST", "/api/publication", { name });
      if (r.status !== 200) return failed("publication", runFailure(r, runNext(r)), { json });
      return name === undefined ? listed(r.body as unknown as PublicationOffer, json, true) : named(r.body as unknown as Named, json, true, where.project.root);
    });
  }
  // Mason down: the command reads the database itself, and the next start reads the publication named
  const st = await runState(where.project);
  if (st.kind === "hung") return failed("publication", { ...asFailure(notAnswering(where.project, st.run)), code: "unreachable" }, { json });
  try {
    const r = await withoutRun(where.project, name);
    if ("message" in r) return failed("publication", r, { json });
    return "saved" in r ? named(r, json, false, where.project.root) : listed(r, json, false);
  } catch (e) {
    if (e instanceof Refusal) return failed("publication", e.failure, { json });
    throw e;
  }
}

/** Mason down: the sources file and the database read here, over one connection, closed after. */
async function withoutRun(p: Project, name: string | undefined): Promise<PublicationOffer | Named | Failure> {
  const src = projectSource(p);
  if ("message" in src) return src;
  const parsed = parseSource(src.resolved, src.from);
  if ("problem" in parsed) return { message: parsed.problem, code: "bad_source", fix: `change the URL where it is (${src.from}) when the database's password or host changed` };
  if (p.config.demo === true) return { message: "the demo database has no change log, so it has no publication to name", code: "refused", fix: "its tables are polled: mason add <table> --sync \"poll 30s\"" };
  // a name is held to the rules before the database is asked (the writer holds it again)
  const at = name === undefined ? null : sourceToEdit(p.folder, p.root, () => projectSource(p));
  const connected = await connectSource(parsed.source);
  if ("failure" in connected) {
    return { message: `could not connect to ${maskedUrl(parsed.source.url)}: ${connected.failure.message}`, code: "unreachable",
      ...(connected.failure.hints.length ? { why: connected.failure.hints.join("; ") } : {}), next: [["mason doctor", "checks the machine and the project's database"]] };
  }
  const pg = connected.pg;
  try {
    const catalog = (await readSourceFacts(pg)).tables;
    const now = namedPublication(src, process.env);
    if (name === undefined || at === null) return await boundedRead(pg, (c) => readOffer(c, { file: src, project: p.config.name, catalog, now, env: process.env }), () => undefined);
    const price = switchPrice(p.config.replication ?? null, name, p.config.name, src, catalog);
    const saved = setPublication(at, name, ownPublication(p.config.name, src.name), process.env);
    const check = await boundedRead(pg, (c) => checkPublication(c, name, publishedTables(src, catalog)), () => undefined);
    return { saved, check, switch: saved.already ? null : price };
  } finally { pg.close(); }
}

/** "insert, update, delete" as a person reads it: which a publication publishes. */
const publishWords = (p: readonly string[]): string => p.length ? p.join(", ") : "nothing";

/** The list: each publication on a line, then the SQL that makes one, then what to run. */
function listed(o: PublicationOffer, json: boolean, up: boolean): number {
  const next: NextStep[] = o.naming.allowed
    ? [["mason publication <name>", "names one of these, or one about to be made, in the sources file, and checks it"]]
    : [["mason doctor", "checks the project's database"]];
  if (json) { out(jsonText(PUBLICATION, { file: o.file, now: o.now, naming: o.naming, tables: o.tables, publications: o.publications, create: o.create }, next)); return 0; }
  const s = styleOut();
  const total = o.tables.length;
  const w = Math.max(0, ...o.publications.map((p) => p.name.length));
  const rows = o.publications.map((p) => `  ${s.cyan(p.name.padEnd(w))}   ${s.dim(`${p.allTables ? "FOR ALL TABLES" : `carries ${p.carries.length} of the ${total} added ${total === 1 ? "table" : "tables"}`} · ` +
    `publishes ${publishWords(p.publish)}${p.publishesChanges ? "" : " (replication needs insert, update and delete)"}`)}`);
  const now = o.now === null ? "None is named. Mason makes its own where it can, but not on a read replica, or for tables its user doesn't own." : `Named now: ${o.now.name}${o.now.from === "env" ? " (from PG_PUBLICATION)" : ""}.`;
  const lines = [s.bold(o.publications.length ? `The database's publications (${o.publications.length}):` : "The database has no publication yet."), ...rows, "", now];
  if (!o.naming.allowed) lines.push(`It can't be named here: ${o.naming.message}. ${o.naming.fix.charAt(0).toUpperCase()}${o.naming.fix.slice(1)}.`);
  if (o.create.sql !== null) lines.push("", `To make one for the added tables, run this as their owner, on the primary:`, "", `  ${o.create.sql}`);
  else lines.push("", "No added table can be read through a publication yet: mason add <table> adds one.");
  if (!up) lines.push("", "Mason is not running: mason start reads the publication named.");
  out(withEnd(lines.join("\n"), { next }, s));
  return 0;
}

/** A name written: what the publication carries and lacks, and what naming it costs. */
function named(r: Named, json: boolean, up: boolean, root: string): number {
  const c = r.check;
  const fixes = c.refused !== null ? (c.refused.sql ? 1 : 0) : c.lacks.filter((x) => x.sql).length;
  const next: NextStep[] = [
    ...(fixes ? [["mason publication " + c.name, "checks it again once its owner has run the SQL above"] as const] : []),
    ...(up ? [["mason status", "each table's sync, and the stream"] as const] : [["mason start", "Mason reads the publication named"] as const]),
  ];
  if (json) { out(jsonText(PUBLICATION, { publication: r.saved.publication, file: r.saved.file, already: r.saved.already, check: c, switch: r.switch }, next)); return 0; }
  const s = styleOut();
  const file = shownPath(root, r.saved.file);
  const head = r.saved.already ? `Publication ${c.name} is named already in ${file}.` : `Named publication ${c.name} in ${file}.`;
  const lines = [s.bold(head)];
  if (c.refused !== null) {
    lines.push(`  ${c.refused.problem}.`);
    if (c.refused.sql) lines.push("", c.exists ? "Run this as the tables' owner, on the primary:" : "To make it, run this as the tables' owner, on the primary:", "", `  ${c.refused.sql}`);
  } else {
    lines.push(`  It carries ${c.carries.length} of the ${c.carries.length + c.lacks.length} added ${c.carries.length + c.lacks.length === 1 ? "table" : "tables"}.`);
    for (const x of c.lacks) lines.push("", `  ${x.table}: ${x.problem}`, ...(x.sql ? [`    ${x.sql}`] : []));
  }
  if (r.switch !== null) {
    lines.push("", `Tables already streamed: ${r.switch.why}.`);
    for (const t of r.switch.tables) lines.push(`  ${t.table}   ${s.dim([t.rows !== null ? `about ${t.rows.toLocaleString("en-US")} rows` : "", t.bytes !== null ? bytesText(t.bytes) : ""].filter(Boolean).join(", "))}`);
  }
  out(withEnd(lines.join("\n"), { next }, s));
  return 0;
}
