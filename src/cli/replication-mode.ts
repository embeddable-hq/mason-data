/**
 * LOGICAL REPLICATION FOR THE TABLES WHOSE `sync:` SAYS SO (the journey to production, item 6; issue 33): a project's run
 * reading its database's change log as production does — a publication, a replication slot, `wal_level = logical` —
 * for each table whose sync is `replication`, beside the polled ones (src/cdc/poll.ts). A developer then meets the setup
 * production needs on their own database first. The sources file decides it, per table, and nothing else does
 * (`mason start --replication`, `--poll`, `--publication` and `MASON_CHANGES` are gone: src/lib/table-sync.ts
 * `removedStartFlags`, `changesRetired`).
 *
 * What it costs the developer's database, said where it happens: Mason creates its slot there (`mason_<deployment>`), and
 * a slot holds WAL while nobody reads it — so `mason stop` says so, and `mason destroy`, or no table replicated any more, drops
 * it (`dropOwnReplication`), verified gone, by the name the start that made it RECORDED (`madeReplication`), never one
 * computed again. The PUBLICATION is Mason's own (`mason_<deployment>`, made and dropped with
 * the slot) unless the operator names one (`publication:` at the top of the sources file, else `PG_PUBLICATION`):
 * that one is the database owner's, read as it is and never created, altered or dropped
 * (src/duck/publication.ts) — on a read replica it is the only way, since CREATE PUBLICATION is refused on a standby.
 *
 * In the ClickHouse service this was cut from, the two modes kept row versions that could not continue each other (a
 * counter per table against WAL positions): a switch was a copy from scratch, which that service did by itself. The DuckDB
 * prototype keeps its copies through a switch: each table is caught up by one poll from its watermark (src/duck/sync.ts
 * `prepareReplication`), and `mason start` says so.
 */
import { createHash } from "node:crypto";
import { replicationNames } from "../cdc/source.ts";
import type { Failure } from "./command.ts";
import { connectSource, systemIdentifier, type Source } from "./preflight.ts";
import { STATE_DIR, type ProjectConfig } from "./project.ts";
import { replicatedEntries, silentOverSlot, syncWritten, type SourceFile } from "./sources.ts";
import { readServerFacts, readSlotFacts, replicationChecks, type ProductionCheck, type ServerFacts } from "./replication-checks.ts";

/** Postgres's longest identifier (NAMEDATALEN - 1): a longer slot name is refused, a longer publication's cut with a notice. */
export const PG_NAME_BYTES = 63;

/**
 * THE NAME A SOURCE'S SLOT AND PUBLICATION ARE MADE FROM, `dev_<project>_<source>` (src/cdc/source.ts replicationNames
 * puts `mason_` before it): one per project AND source, the source the sources file's name, since a project will sync
 * several databases, each with a slot of its own. Lower case, `_` for any other character, as a slot's name must be. A
 * project (48 at most) and a source (48) can pass Postgres's 63 bytes: then a readable prefix and `_` and 8 hex
 * characters of the whole name's sha256, so two names sharing a long prefix never meet and none is ever cut silently.
 */
export function deploymentOf(project: string, source: string): string {
  const full = `dev_${project}_${source}`.toLowerCase().replace(/[^a-z0-9_]/g, "_");
  const room = PG_NAME_BYTES - "mason_".length;
  if (full.length <= room) return full;
  return `${full.slice(0, room - 9)}_${createHash("sha256").update(full).digest("hex").slice(0, 8)}`;
}

/** The slot and publication a project's run reads in replication mode; `owned` when the publication is Mason's own. */
export interface ProjectReplication { publication: string; slot: string; owned: boolean }

/**
 * The publication and slot a project's run reads: the publication `named` (the sources file's or `PG_PUBLICATION`:
 * `namedPublication`, or the recorded one), else Mason's own — by the change reader's own rule (src/cdc/source.ts `replicationNames`),
 * which also says whether it is Mason's to make. The slot is always the project's own.
 */
export function projectReplication(name: string, source: string, named: string | null = null): ProjectReplication {
  const { publication, slot, owned } = replicationNames(named ? { PG_PUBLICATION: named } : {}, deploymentOf(name, source));
  return { publication, slot, owned };
}

/**
 * WHAT REPLICATION MODE MADE ON THE DATABASE, as the start that made it recorded it (`config.json` `replication`): what
 * a start whose sources file replicates no table, and `mason destroy`, drop. Recorded, never computed again, so a name that changes since — the sources file
 * renamed, the naming rule — never leaves a slot that nobody drops, holding the database's WAL for ever. A project with
 * no record (none started in replication mode since it was kept) has the names the rule gives now.
 */
export function madeReplication(cfg: Pick<ProjectConfig, "name" | "publication" | "replication">, source: string): ProjectReplication {
  return cfg.replication ?? projectReplication(cfg.name, source, cfg.publication ?? null);
}

/**
 * THE PUBLICATION A START READS, and where it is named: the sources file's `publication:` (its `${PG_PUBLICATION}`
 * resolved), else `PG_PUBLICATION` in the environment, else none — Mason's own, which `publication: null` asks for past
 * the environment too. NEVER the one an earlier start recorded, read silently: a record the file does not take up is
 * refused (`recordRefusal`), so what runs is what is committed.
 */
export function namedPublication(file: { publicationName: string | null; publication?: SourceFile["publication"] }, env: NodeJS.ProcessEnv): { name: string; from: "file" | "env" } | null {
  if (file.publicationName !== null) return { name: file.publicationName, from: "file" };
  if (file.publication && "own" in file.publication) return null;
  if (env.PG_PUBLICATION) return { name: env.PG_PUBLICATION, from: "env" };
  return null;
}

/**
 * WHAT `.mason/config.json` RECORDS AND THE SOURCES FILE DOES NOT SAY, refused before anything is written or connected
 * (one report, for the start that is typed, the run it spawns and `mason serve`). The file says how a project replicates,
 * and a file that is silent is an omission, not a decision, whose price is on someone's production database:
 *   - a project that streams (a slot recorded, of any release, or an older Mason's `changes: "replication"`) under a file
 *     naming tables with no `sync:` at its top or on any entry would have its slot dropped, and streaming again copies
 *     every table whole. Any `sync:` written is the file saying so: `off` or `poll <interval>` confirms the drop,
 *     `replication` keeps the slot. The run's re-read holds the same line (`silentOverSlot`, `rereadSources`).
 *   - a project that replicates through a publication it recorded, with no `publication:` and no `PG_PUBLICATION`,
 *     would silently make and read a publication of Mason's own. The literal `publication: null` asks for that on purpose.
 *   - `publication: null` beside a set `PG_PUBLICATION` says two things, and one of them is a CREATE on the source.
 * `file` null: there is no sources file (a serve would write one saying `sync: off`, which must not read as a choice). A
 * project is told the first two at once: the first edit must not meet the second refusal.
 */
export function recordRefusal(cfg: Pick<ProjectConfig, "changes" | "publication" | "replication">, file: (Pick<SourceFile, "sync" | "tables" | "publication"> & { publicationName: string | null }) | null,
  env: NodeJS.ProcessEnv, shown: string, cmd: "mason start" | "mason serve"): Failure | null {
  const recorded = cfg.publication ?? null;
  const declined = file?.publication != null && "own" in file.publication;
  const unnamed = recorded !== null && !declined && namedPublication(file ?? { publicationName: null }, env) === null;
  const next: Failure["next"] = [[cmd, "once the file says it; nothing was dropped or changed"]];
  if (declined && env.PG_PUBLICATION) {
    return { message: `${shown} says publication: null, and PG_PUBLICATION names ${env.PG_PUBLICATION}`, code: "refused",
      why: "one asks Mason to make a publication of its own on your database, the other to read that one, and the file would win by saying nothing of the setting",
      fix: `for Mason's own, unset PG_PUBLICATION; to read ${env.PG_PUBLICATION}, take publication: null out of ${shown}`, next };
  }
  const slotRecorded = (cfg.replication ?? null) !== null;
  const older = cfg.changes === "replication";
  if (file === null ? slotRecorded || older : older ? !syncWritten(file) : silentOverSlot(slotRecorded, file)) {
    const slot = cfg.replication?.slot;
    const made = `${slot === undefined ? "its replication slot" : `replication slot ${slot}`}${(cfg.replication?.owned ?? recorded === null) ? " and Mason's publication" : ""}`;
    return { message: `this project streams, and ${file === null ? "it has no sources file to say so" : `${shown} does not say so: no sync: at its top or on an entry`}`, code: "refused",
      why: `${older ? `an older Mason recorded that this project streams every table (changes: replication in ${STATE_DIR}/config.json)` : `${STATE_DIR}/config.json records that this project streams`}; left unsaid, sync is off, which drops ${made}, and streaming again reads every table whole from your database`,
      fix: file === null
        ? `mount the project folder with its sources file (MASON_PROJECT), or make ${shown} there with kind: postgres, url: \${DATABASE_URL}, tables: and the tables it streams, and sync: replication${unnamed ? ` and publication: ${recorded}` : ""} to keep streaming; sync: off or sync: poll <interval> in it instead confirms dropping ${made}`
        : `to keep streaming, write sync: replication${unnamed ? ` and publication: ${recorded}` : ""} at the top of ${shown}; to drop ${made}, confirm it with sync: off or sync: poll <interval> there`, next };
  }
  if (unnamed && file !== null && replicatedEntries(file).length > 0) {
    return { message: `this project reads publication ${recorded}, and ${shown} does not name it`, code: "refused",
      why: `${STATE_DIR}/config.json records ${recorded}, its owner's, named at an earlier start; with no publication: line and no PG_PUBLICATION, Mason would make and read a publication of its own on your database instead`,
      fix: `to keep reading it, write publication: ${recorded} at the top of ${shown}; for a publication of Mason's own, write publication: null there`, next };
  }
  return null;
}

/**
 * THE PUBLICATION A RUN READS, decided in ONE place for a start and for a run that reads its sources file again
 * (src/cli/dev.ts; issue 1247): what the record and the file say is refused first (`recordRefusal`), and only then is
 * the publication the file or `PG_PUBLICATION` names read, else Mason's own. A run up that meets a refusal keeps the
 * publication it reads and says the refusal, which the next start refuses the same way: a `publication:` line taken
 * out by hand never switches a running Mason to a publication of its own (the review of PR 1248: it dropped the slot,
 * and on a standby its CREATE PUBLICATION failed). What the switch drops is `staleReplication`'s, at the start and in
 * the sync alike.
 */
export function publicationToRead(cfg: Pick<ProjectConfig, "name" | "changes" | "publication" | "replication">, source: string,
  file: Pick<SourceFile, "sync" | "tables" | "publication"> & { publicationName: string | null }, env: NodeJS.ProcessEnv, shown: string,
  cmd: "mason start" | "mason serve"): { refused: Failure } | { named: { name: string; from: "file" | "env" } | null; repl: ProjectReplication } {
  const refused = recordRefusal(cfg, file, env, shown, cmd);
  if (refused !== null) return { refused };
  const named = namedPublication(file, env);
  return { named, repl: projectReplication(cfg.name, source, named?.name ?? null) };
}

/**
 * Whether the developer's database can be read by replication: what refuses it (wal_level, the role — REPLICATION, a
 * superuser, or RDS's rds_replication membership, as `replicationChecks` reads them — a free slot and WAL sender, a
 * standby before 16, and a standby with no publication named: Mason cannot make its own there), and what is only worth
 * saying (the WAL cap), from the production checks' own rules.
 */
export function readinessVerdict(facts: ServerFacts, slot: string, slotFacts: Awaited<ReturnType<typeof readSlotFacts>>, repl: Pick<ProjectReplication, "publication" | "owned">): { refused: ProductionCheck[]; warnings: ProductionCheck[] } {
  const checks = readinessChecks(facts, slot, slotFacts, repl);
  return { refused: checks.filter((x) => checkState(x) === "refused"), warnings: checks.filter((x) => checkState(x) === "warn") };
}

/** Every check `readinessVerdict` judges, in order: `replicationChecks`, then on a standby with no publication named, the
 *  publication Mason cannot make there. The web page's Sync choice lists them all (src/cli/sync-choice.ts). */
export function readinessChecks(facts: ServerFacts, slot: string, slotFacts: Awaited<ReturnType<typeof readSlotFacts>>, repl: Pick<ProjectReplication, "publication" | "owned">): ProductionCheck[] {
  const checks = replicationChecks(facts, slot, slotFacts);
  // a standby takes no CREATE PUBLICATION (it is read-only): the publication must be the primary's, named
  if (facts.standby && repl.owned) {
    checks.push({ name: "publication", ok: false, detail: `this database is a read replica, where Mason cannot make its publication ${repl.publication} (CREATE ` +
      "PUBLICATION is refused on a standby). Create one on the primary for the tables whose sync: is replication, then name it: publication: <name> at the top of the sources file" });
  }
  return checks;
}

/**
 * WHAT A CHECK MEANS TO A START OR AN EDIT THAT REPLICATES, one rule for every reader: `refused` (it failed, or could
 * not tell: fail closed); `warn`, a cost to know that refuses nothing — no WAL cap (a laptop's database has no cap on its
 * slots by default: worth saying, never a reason to refuse a dev run), or a check marked `warn`; else `ok`.
 */
export function checkState(c: ProductionCheck): "ok" | "warn" | "refused" {
  if (c.name === "WAL cap" && c.ok === false) return "warn";
  if (c.ok !== true) return "refused";
  return c.warn === true ? "warn" : "ok";
}

export async function replicationReadiness(source: Source, repl: ProjectReplication): Promise<{ refused: ProductionCheck[]; warnings: ProductionCheck[] } | { failure: string }> {
  const c = await connectSource(source);
  if ("failure" in c) return { failure: c.failure.message };
  try {
    return readinessVerdict(await readServerFacts(c.pg), repl.slot, await readSlotFacts(c.pg, repl.slot), repl);
  } finally { c.pg.close(); }
}

/**
 * A TABLE SET TO `sync: replication` WHILE THE RUN IS UP, in a run that replicated nothing when it started (so the
 * database was never checked for it): the start's own checks, as the edit's refusal — what the database lacks, and the
 * line that keeps the table polled — or null when it may replicate. `tables` are the entries' names (`orders`).
 */
export function liveReadinessFailure(ready: Awaited<ReturnType<typeof replicationReadiness>>, tables: readonly string[], shown: string, database: string): Failure | null {
  const refused: ProductionCheck[] = "failure" in ready ? [{ name: "database", ok: false, detail: ready.failure }] : ready.refused;
  if (!refused.length) return null;
  const one = tables.length === 1;
  return { message: `${tables.join(", ")} cannot be kept current by logical replication from ${database}: ${refused.map((c) => c.name).join(", ")}`, code: "refused",
    why: refused.map((c) => `${c.name}: ${c.detail}${c.sql ? ` (${c.sql})` : ""}`).join("\n"),
    fix: `poll ${one ? "it" : "them"} instead: mason add ${tables[0]} --sync "poll 5m"${one ? "" : " (and each of the others)"}, or sync: poll 5m on ${one ? "its entry" : "their entries"} in ${shown}, ` +
      "which needs none of this — or fix the database as said, then mason stop && mason start",
    next: [[`mason add ${tables[0]} --sync "poll 5m"`, "polls it with SELECTs instead"]] };
}

/** The statements that remove what replication mode made, for a person to run when Mason could not: the slot, and the
 *  publication only when it is Mason's own (a named one is its owner's). */
export function dropStatements(o: ProjectReplication): string {
  return `SELECT pg_drop_replication_slot('${o.slot}') FROM pg_replication_slots WHERE slot_name = '${o.slot}' AND NOT active;` +
    (o.owned ? ` DROP PUBLICATION IF EXISTS ${o.publication};` : "");
}

/** The statement that lists Mason's replication slots on a database (each named `mason_…`, `replicationNames`), for a
 *  person to find the one to drop when its name is not known (a hosted replica's record of it could not be read). */
export function listSlotsStatement(): string {
  return "SELECT slot_name, database, active FROM pg_replication_slots WHERE left(slot_name, 6) = 'mason_';";
}

/**
 * WHAT THE RECORD NAMES THAT THIS START NO LONGER READS, to drop before the record names the new one (each holds what
 * Mason made on a database nothing would drop otherwise): a slot under another name (the sources file renamed), with
 * Mason's own publication; and THE SLOT ITSELF when the project now reads another publication through it — Mason's own
 * to a named one, a named one to Mason's own, one named to another — with Mason's own publication when that was the one
 * read (issue 893). A slot resumes from its acknowledged position, and pgoutput reads a publication through the catalog
 * as of each change it decodes: a transaction open while the new publication was made, committed after, met no such
 * publication — Postgres 18 skipped its changes with a WARNING alone (rows lost silently), Postgres 16 failed the
 * stream for good. Dropped, the slot is made anew by the run (src/duck/sync.ts `prepareReplication`; its creation
 * waits for every transaction open by then), and each replicated table is caught up by one poll, a full read of it on
 * the database: the switch's price, said in `why`. The same name read on (Mason's own named as such) keeps both: it is
 * the publication the slot read.
 */
export function staleReplication(was: ProjectReplication | null, now: ProjectReplication): { drop: ProjectReplication; why: string } | null {
  if (was === null) return null;
  if (was.slot !== now.slot) return { drop: was, why: `this source's slot is ${now.slot} now` };
  if (was.publication !== now.publication) {
    return { drop: was, why: `the tables whose sync is replication are read through publication ${now.publication} now (${now.owned ? "Mason's own" : "its owner's"}), not ${was.publication}. ` +
      "A slot that read another publication can miss a transaction open across the switch, so the slot is made anew and each of those tables is caught up by one poll: one full read of it on the database" };
  }
  return null;
}

/**
 * Drop what replication mode made on the developer's database — the slot, and the publication when it is Mason's own,
 * never one the operator named — and verify it is gone: what was dropped, in words. A slot a reader still holds is never
 * dropped (the run must be stopped first): that is a failure, once the walsender of a run that just stopped has had
 * 10 s to let it go (a restart, a deploy).
 */
export async function dropOwnReplication(source: Source, o: ProjectReplication, from: { systemIdentifier: string | null } | null = null): Promise<string[]> {
  const c = await connectSource(source);
  if ("failure" in c) throw new Error(`could not connect to drop them: ${c.failure.message}`);
  const pg = c.pg;
  const lit = (s: string): string => `'${s.replace(/'/g, "''")}'`;
  try {
    // the server the copy came from (its system identifier, recorded at the copy): another one has none of its slot
    if (from?.systemIdentifier) {
      const now = await systemIdentifier(pg);
      if (now !== null && now !== from.systemIdentifier) {
        throw new Error(`${source.database} on ${source.host} is another server than the synced data came from (system identifier ${now}, the synced data's ${from.systemIdentifier}), where the slot is: put that server's URL back in the sources file and run mason destroy again, or drop them there by hand`);
      }
    }
    const dropped: string[] = [];
    let slot = await readSlotFacts(pg, o.slot);
    // the walsender of a run that just stopped lets the slot go a moment later: waited for, at most 10 s
    for (let i = 0; slot?.active === true && i < 100; i++) { await new Promise((res) => setTimeout(res, 100)); slot = await readSlotFacts(pg, o.slot); }
    if (slot) {
      if (slot.active) throw new Error(`replication slot ${o.slot} is in use by a reader: stop it first`);
      await pg.query(`SELECT pg_drop_replication_slot(${lit(o.slot)})`);
      dropped.push(`replication slot ${o.slot}`);
    }
    const hasPub = async (): Promise<boolean> => (await pg.query(`SELECT 1 FROM pg_publication WHERE pubname = ${lit(o.publication)}`)).rows.length > 0;
    if (o.owned && await hasPub()) {
      await pg.query(`DROP PUBLICATION IF EXISTS "${o.publication.replace(/"/g, '""')}"`);
      dropped.push(`publication ${o.publication}`);
    }
    // verified, never assumed: a slot left behind holds the database's WAL for ever
    if (await readSlotFacts(pg, o.slot)) throw new Error(`replication slot ${o.slot} is still there after pg_drop_replication_slot`);
    if (o.owned && await hasPub()) throw new Error(`publication ${o.publication} is still there after DROP PUBLICATION`);
    return dropped;
  } finally { pg.close(); }
}
