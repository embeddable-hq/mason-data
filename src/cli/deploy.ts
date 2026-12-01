/**
 * `mason deploy` — THE PROJECT IN THIS FOLDER SENT TO A REPLICA ON A HOSTED MASON SERVICE, and its outcome waited for
 * (docs/HOSTED-API.md "Deploying a project"). Only the project's files travel: what Mason reads to run it, never this
 * machine's `.env`, `.mason/` or anything else beside them.
 *
 * 1. THE PROJECT IS CHECKED HERE FIRST, OFFLINE, by Mason's own readers, as `mason start` checks it before it connects
 *    (src/cli/dev.ts): the version pin (src/lib/project-version.ts, src/cli/pin.ts), the sources file's text
 *    (src/cli/sources.ts `readSourceFile`, the first half of `readSource`), the roles file against the tables the
 *    sources file names (src/cli/roles.ts `roleProblems`, the check `resolveRoles` makes, without the database's
 *    columns), and the generated tables (src/cli/generated-files.ts `readGenerated`, whose refusals are said and never
 *    stop a project, as at a start). No database is connected to: the URL is the replica's environment's there, and the
 *    `.env` here may name a development database. A project the check refuses is refused here, and nothing is sent.
 *
 * 2. THE FILES ARE `projectFiles` (src/lib/project-files.ts), the one list of a project's files, read whole: each a
 *    regular file inside the project folder (a symbolic link that leaves it is refused), valid UTF-8, at most
 *    `MAX_FILE_BYTES`, all of them at most `MAX_TOTAL_BYTES` and `MAX_FILES`, each path in the grammar the contract
 *    names (`PATH_SEGMENT`). Every file the readers above read must be one of them: a file read through a linked folder,
 *    which the list does not follow, would be checked here and missing there. A `url:` written with its password is
 *    refused: the replica keeps the files it runs, and a secret is never one of them.
 *
 * 3. `--dry-run` prints what would be sent (each path, its size, its sha256) and sends nothing; signed in, what it
 *    changes on the replica too (6).
 *
 * 4. THE REPLICA is `--replica <org>/<name>`, else `MASON_REPLICA`, and THE TOKEN `MASON_TOKEN`, else the saved login
 *    for the service: src/cli/replica.ts's one reader of each (`replicaOf`, `tokenFor`), `mason user --replica`'s too.
 *
 * 5. THE WAIT is bounded by `--timeout` (an interval, 10m by default): a poll every `POLL_MS`, or what `Retry-After`
 *    asks; an answer that cannot say (no answer, a 429, a 5xx) is a wait, never an outcome. Exit 0 only when the
 *    replica runs this deploy; 1 when Mason there refused it (its failure's words printed as they came) or the deploy
 *    failed; 124 at the timeout, which stops nothing: the deploy's id says where to look. The same clock bounds the
 *    wait BEFORE a deploy is made: a POST answered `503` (the replica is being checked or created, or its machine is not
 *    connected) or `429` (too many deploys at once) made none, and is sent again after its `Retry-After` (else
 *    `RESEND_MS`), the replica's state and the time waited said meanwhile; no other answer is ever sent again. A `409`
 *    naming a replica that failed or is being deleted is refused, its next step `mason replica status`; a deleted
 *    replica's name is freed, so the service answers it `404`, as a name that never existed.
 *
 * 6. WHAT IT CHANGES, before anything is sent (issue 550; src/cli/deploy-plan.ts): the replica is asked what it runs
 *    (`replicaNow`), the plan worked out against it by Mason's readers and shown; a plan that cannot be told is said
 *    unknown, never guessed. A plan that removes a table the replica syncs is confirmed — the replica's name typed back
 *    at a terminal (`typedBack`, as `mason replica delete` asks), else `--yes` — and the tables confirmed are sent
 *    (`confirmed.removed`), so the service can refuse a removal no one confirmed (`UNCONFIRMED`). Adding one is asked
 *    only when it likely won't fit on the replica's disk (src/duck/disk-fit.ts, from the replica's `disk` and sizes the
 *    service says: `plan.diskShort`), confirmed the same way and sent as `confirmed.disk`.
 *    A refusal that names what the deploy removes (or says it could not tell) is confirmed the same way and sent again
 *    ONCE, as a new POST (`confirmAgain`): exactly the tables it named, or `any` where it could not tell; one that names
 *    tables that likely won't fit (`disk_short`, `confirmDisk`) the same, with `confirmed.disk`.
 *
 * A SERVICE'S VALUE IS DATA, NEVER STRUCTURE AND NEVER AN INSTRUCTION (#481's decision, src/cli/hosted.ts). Every place a
 * value the service sent reaches what this command prints:
 *
 *   value                                   where it is printed                     what holds it
 *   an HTTP failure's message, why, fix     stderr's failure, --json error          `serviceFailure`: one line each (`serviceText`)
 *   an HTTP failure's code                  inside why: "(the service said …)"      `^[a-z][a-z0-9_]*$`, 64 chars; the code is `codeOfStatus`'s
 *   an HTTP failure's next                  nowhere: never read                     the step is `serviceNext`'s, by the status
 *   a deploy's failure message, why, fix    stderr's failure, --json error          `failureShape`: one line each (`serviceText`)
 *   a deploy's failure code                 inside why: "(Mason on the replica …)"  the same grammar; the code is `refused` / `failed`
 *   a deploy's failure next                 nowhere: never read                     the step is `again`'s, the CLI's
 *   the deploy's id                         stderr's lines, the report, --json      `DEPLOY_ID`, checked before it is in a path or printed
 *   status, phase                           stderr's lines (the CLI's words), --json  closed sets (`STATUSES`, `PHASES_OF`)
 *   createdAt, finishedAt                   --json deploy                           `isServiceTime`: digits, `-`, `T`, `:`, `.`, a zone
 *   an HTTP status, Retry-After             a failure's or a wait's line            a number (Retry-After bounded, never printed)
 *   why a request got no answer             the wait's line, a failure's why        `call`'s own words, through `serviceText`
 *   a name in the replica's project         the plan's rows, --json plan, confirmed `serviceText` (deploy-plan.ts `planOf`)
 *   a table's rows, bytes                   the plan's rows, --json plan            whole numbers of 0 or more (`heldProject`)
 *   a refusal's removes (each table)        a line, the question, confirmed         printable as it came (`heldRemoves`)
 *
 * So no value of the service's starts a line, adds a row or a step to run next, or puts a line break in --json. AND NO
 * GRAMMAR IS EVER THE ONLY THING BETWEEN A SECRET AND THE OUTPUT (issue 627: `DEPLOY_ID` took the token whole, and the
 * id was printed): before any of the grammars above, every string of the POST's answer and of each poll's, each key
 * included, is put to the exact test (src/cli/hosted.ts `carriesNoSecret`: an echo of the token, `ECHO_RUN` of its body
 * in a row in one string; a token's or a password's shape), and an answer that carries one is refused whole, said by its
 * status. A failure's words (message, why, fix) alone are free text, masked by `serviceText` as every failure's are; its
 * code is put to the same test (`failureShape`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { errorJson, exitOf, failed, jsonText, parseCommand, reportText, serviceStyle, strict, withEnd, type CommandSpec, type Failure, type NextStep } from "./command.ts";
import { call, tooLarge, carriesNoSecret, carriesSecret, failureShape, isFailure, isServiceTime, MISDIRECTED, serviceAddress, serviceFailure, serviceNext, serviceOf, serviceText, unexpected, type Answer } from "./hosted.ts";
import { replicaOf, replicaText, REPLICA_ENV, tokenFor, type Replica } from "./replica.ts";
import { canAsk, pinRefusal, replicaAnswer, typedBack, wordless } from "./replica-hosted.ts";
import { heldProject, heldRemoves, heldShortages, MAX_DEPLOY_ANSWER, planOf, planRows, removedText, RESYNC, type Plan, type TableSize } from "./deploy-plan.ts";
import { DISK_SHORT, diskShortWords, type DiskFit } from "../duck/disk-fit.ts";
import { holdOutput } from "./output-gate.ts";
import { maskedUrl } from "./preflight.ts";
import { folderPlace, PROJECT_FOLDER, theProjectFolder, type ProjectFolder } from "./project.ts";
import { commandPinProblem } from "./pin.ts";
import { readPin } from "../lib/project-version.ts";
import { projectFiles } from "../lib/project-files.ts";
import { readSourceFile, shownPath } from "./sources.ts";
import { readRoles, roleProblems, rolesFailure, rolesFile } from "./roles.ts";
import { readGenerated } from "./generated-files.ts";
import { refusalText } from "../duck/generated-plan.ts";
import { MAX_POLL_SECONDS, MIN_POLL_SECONDS, parseDuration } from "../lib/table-sync.ts";
import { textEntry } from "../lib/log.ts";
import { shellWord } from "../lib/shell-word.ts";
import { sayAgain } from "./commands.ts";
import { err as styleErr, out as styleOut, stepRenderer, type Style } from "./style.ts";
import { version } from "./version.ts";

/** The bounds of what a deploy sends: one file, all of them, how many. */
export const MAX_FILE_BYTES = 256 * 1024;
export const MAX_TOTAL_BYTES = 1024 * 1024;
export const MAX_FILES = 500;
/** One part of a sent path: what the contract takes (a dotfile is never a project file). */
export const PATH_SEGMENT = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const MAX_PATH = 255;
/** How often the deploy's state is asked for, when the service asks no other. */
export const POLL_MS = 2_000;
/** How long before a deploy is sent again after a `503` or a `429` that names no wait the CLI reads (no `Retry-After`,
 *  or one in another form): short, and bounded by `--timeout` as every wait is. */
export const RESEND_MS = 5_000;
/** How often a wait to send says how long it has waited (a terminal's spinner; elsewhere `sayAgain` decides). */
const TICK_MS = 1_000;
const DEFAULT_TIMEOUT = "10m";
/** A deploy's id, as it goes into a path: the contract's grammar. */
const DEPLOY_ID = /^[A-Za-z0-9_-]{1,64}$/;
const STATUSES = ["queued", "applying", "starting", "running", "refused", "failed"] as const;
type Status = typeof STATUSES[number];
const FINAL: ReadonlySet<Status> = new Set(["running", "refused", "failed"]);

/** Everything this command prints can hold the service's text, so it is ALL drawn in serviceStyle (src/cli/command.ts):
 *  on a terminal every line is broken by the CLI at the width, never by the terminal, each continuation at column 4 or
 *  deeper — the report, the progress, the spinner's line, a failure and a warning alike. */
const outStyle = (): Style => serviceStyle(styleOut());
const errStyle = (): Style => serviceStyle(styleErr());
const out = (m: string): void => { process.stdout.write(`${m}\n`); };
/** Progress on stderr, a line or several: on a terminal through the strict renderer's last pass (`strict`,
 *  src/cli/command.ts), every line within the terminal's width whatever it is, each continuation where no line of the
 *  CLI's starts — the phase lines, a step's end (its ✔ or ✘ line), the wait's note and a warning alike. */
const say = (m: string): void => { process.stderr.write(`${strict(m, errStyle())}\n`); };
/** A step's label as the spinner draws it on one line (`⠋ label …`, six columns beside it): cut to fit within the
 *  terminal's width, never reaching its edge; null when not even a word fits, and then no spinner turns. */
const clipped = (label: string): string | null => {
  const width = errStyle().columns;
  if (width === undefined) return label;
  const room = width - 1 - 6, chars = [...label];
  if (room < 8) return null;
  let n = 0, i = 0;
  for (; i < chars.length; i++) { n += chars[i]!.codePointAt(0)! <= 0x7e ? 1 : 2; if (n > room) break; }
  return i < chars.length ? `${chars.slice(0, Math.max(0, i - 1)).join("")}…` : label;
};
/** A failure said for a person in serviceStyle, or under --json as data. */
const fail = (f: Failure | Parameters<typeof failed>[1], o: { json: boolean }): number => failed("deploy", f, { json: o.json, style: errStyle() });

export const DEPLOY: CommandSpec & { needs: "files" } = {
  needs: "files",
  name: "deploy",
  summary: "send this project to a replica on a hosted Mason service, and wait until the replica runs it",
  usage: `usage: mason deploy [--replica <org>/<name>] [--dry-run] [--yes] [--timeout <duration>] [--json]

  Sends this project's files (what mason/ holds that Mason reads: the sources file, mason.yml, roles.yml, the
  generated tables — never .env, .mason/, a dotfile or a file that is not YAML) to a replica on a hosted Mason
  service, then waits until Mason on the replica runs them, or refuses them. The project is checked here first, as
  mason start checks it, without connecting to any database (the replica's own environment names its URL); a
  project that would be refused is refused here, and nothing is sent. A url: written with its password is refused:
  write url: \${DATABASE_URL} and set it on the replica.

    mason deploy --replica acme/shop
    mason deploy --replica acme/shop --dry-run     what would be sent and what it changes, sending nothing
    mason deploy --replica acme/shop --yes         in CI: a deploy that removes synced tables goes ahead
    MASON_REPLICA=acme/shop mason deploy --timeout 30m

  --replica <org>/<name>   the replica to deploy to (else MASON_REPLICA)
  --dry-run                print each file that would be sent, its size and its sha256, and what it changes on
                           the replica (when signed in), and send nothing (no login needed for the files)
  --yes                    a deploy that removes tables the replica syncs, or syncs one that likely won't fit on
                           its disk, goes ahead without asking (CI, a coding agent: where no person is asked, such a
                           deploy is refused without it)
  --timeout <duration>     how long to wait for the outcome, a wait to send included (default ${DEFAULT_TIMEOUT}; 1s
                           to 24h; a bare number is seconds); a deploy sent goes on after it
  --json                   as data: its shape is at the end

  The replica is --replica <org>/<name>, else MASON_REPLICA (each part lower case letters, digits and -). The login
  is MASON_TOKEN, else this machine's (mason login); the service is MASON_CLOUD_URL, else the default. Progress
  goes to stderr; the answer is printed when it ends.

  It needs no mason init: with no .mason/ in this folder or above, the project is this folder's own mason/
  (with a mason.yml or a YAML file in sources/), or the mason/ of the folder mason -C <folder> deploy names,
  and never a mason/ elsewhere. Only that mason/ is sent, and its folder is said with what is sent.

  While the replica is being created (or the service asks for a wait: too many deploys at once), it waits as the
  service asks and sends the deploy again, within --timeout, saying the replica's state and how long it has waited.
  A replica that failed or is being deleted is refused: mason replica status says its state.
  Before it sends, it asks what the replica runs now, and shows what the deploy changes there: the tables it
  adds (each a first sync) and removes (its synced data dropped), with their sizes where the service says them;
  the tables whose columns, key or sync change; the generated tables and roles added, removed or changed; the
  pin. A deploy that removes a table the replica syncs asks for the replica's name to be typed back at a
  terminal; elsewhere (and with --json) it is refused, naming each table, unless --yes is given. Adding a table
  is asked about only when it likely won't fit: where the service says the replica's free disk and the room it
  keeps for queries that spill to disk, each table the deploy syncs whole (added, or its columns or key changed) is
  held to it at the size the service says, and one that likely won't fit is said in the plan and confirmed the same
  way (code disk_short where it is refused). A service that does not say what the replica runs (an older one), or an answer this
  mason cannot read, leaves the plan unknown: said, never guessed, and the deploy goes ahead.
  The service refuses a deploy that removes a table not confirmed: when its refusal names the tables, they are
  said and confirmed the same way (typed back, else --yes), and the deploy is sent again once, a new deploy, its
  removal confirmed as named (the clock of --timeout starts again); when it says it could not tell which tables,
  the confirmation accepts any removal: any synced table the deploy removes will be dropped. A service that
  refuses tables that likely won't fit on the replica's disk (disk_short, naming them with their numbers) is
  answered the same way: confirmed (typed back, else --yes), and the deploy sent again once, confirming them.
  It asks the replica's Mason version too: a project whose mason.yml pin the replica would not run
  (neither the version it runs nor a newer one it has installed) is refused, naming both, with the ways out
  (write the project for the replica's Mason, or mason replica upgrade). A service that does not say the
  version, or whose answer cannot be read, leaves the check to the replica, which refuses such a project itself;
  a JSON answer that carries the login's token, or a token's shape, anywhere (its words included) is refused,
  and nothing is sent.
  When its answer says another address serves the replica, nothing is sent: it says both addresses and the way
  out, MASON_CLOUD_URL=<address> mason login, then mason deploy again with that MASON_CLOUD_URL set. A 421 to that
  question stops it too, nothing sent, said in the service's words. It never sends the project or the login to
  another address by itself.

  Exit status: 0 the replica runs it (or a dry run printed); 1 refused here (a removal not confirmed included; on
  a dry run signed in, a pin the replica would not run, a replica served at another address or an answer carrying
  the token too) or by the service (unconfirmed_removal included), refused by Mason on the replica (its words printed as they came, the code the CLI's own), the deploy failed, or the service answered
  outside its contract; 2 a wrong command line; 124 the wait timed out (nothing stopped: the deploy's id says where
  to look; or, before one was sent, no deploy was made). Whatever the service sends, it never makes the exit 0, 2
  or 124.

  The --json answer, once it ends: { dryRun, replica (null when none is named on a dry run),
    service, folder (the folder whose files are sent), files: [{ path, size, sha256 }],
    totalBytes, warnings (the generated tables refused, as mason start says them, each one
    line), plan (what the deploy changes on the
    replica: { tables: { added, removed: [{ table, rows, bytes }], changed: [{ table,
    columns, key, sync: { from, to } | null }] }, diskShort (the tables it syncs whole that likely
    won't fit on the replica's disk: [{ table, estimateBytes, freeBytes, reserveBytes, pendingBytes,
    spillSet, resync, fits }]), generatedTables: { added, removed,
    changed }, roles: { added, removed, changed, default: { from, to } | null }, pin:
    { from, to } | null }; rows and bytes null where not known; null when it cannot be
    shown), planUnknown (why it cannot be shown, else null), confirmed (the removal the deploy
    sent as confirmed: { removed: [table], any (present, true, when any removal was accepted), disk (present,
    true, when tables that likely won't fit on the replica's disk were confirmed) };
    null when none), deploy ({ id, status (queued,
    applying, starting, running, refused, failed), phase (null, checking, writing,
    restarting, syncing), createdAt, finishedAt };
    null on a dry run), error (when the replica refused it, it failed or the wait timed out:
    { code, message, why, fix }), next }
`,
  options: { replica: { type: "string" }, "dry-run": { type: "boolean", default: false }, yes: { type: "boolean", default: false }, timeout: { type: "string" }, json: { type: "boolean", default: false } },
  json: ["dryRun", "replica", "service", "folder", "files", "totalBytes", "warnings", "plan", "planUnknown", "confirmed", "deploy", "error", "next"],
};

/** A file as it is sent: its path (relative to the project folder, `/` between its parts), size in bytes, sha256 of its
 *  bytes (lower case hex), and its text. */
export interface DeployFile { path: string; size: number; sha256: string; content: string }

/** What the project's check says beside a pass: the generated tables refused (said, as a start says them). */
export interface Checked { warnings: string[] }

/** A `url:` that carries a password: in the URL's user part, or as a `password=` parameter. */
function writesPassword(url: string): boolean {
  return maskedUrl(url) !== url || /(?:^|[\s?&;])password\s*=/i.test(url);
}

/**
 * THE PROJECT CHECKED AS `mason start` CHECKS IT BEFORE IT CONNECTS, offline: the pin, the sources file, the roles
 * file against the tables the sources file names, the generated tables (said, never refusing). A Failure for what a
 * start would refuse; else the warnings, and every file the check read (each must be among the files sent).
 */
export function checkProject(p: ProjectFolder, cliVersion: string = version()): (Checked & { read: string[] }) | Failure {
  const read: string[] = [];
  // the pin: a mason.yml that cannot be read is refused whatever this command's version (a checkout's `dev` checks no
  // version, and the replica's image reads the same file)
  const pin = readPin(p.folder);
  if ("problem" in pin) return { message: pin.problem, code: "refused", fix: `edit ${shownPath(p.root, pin.file)}: write version: <x.y.z>, the Mason version the project is written for` };
  if (pin.pin !== null) read.push(pin.file);
  const pinned = commandPinProblem(p.folder, cliVersion);
  if (pinned) return { message: pinned.problem, code: "refused", ...(pinned.ways.length ? { fix: pinned.ways.join("; or ") } : {}) };

  const src = readSourceFile(p.folder, p.root);
  if ("message" in src) return src;
  read.push(src.file);
  if ("literal" in src.url && writesPassword(src.url.literal)) {
    const shown = shownPath(p.root, src.file);
    return { message: `${shown}: url: is written with its password`, code: "refused",
      why: "a deploy sends the project's files to the replica, which keeps them: a password is never one of them",
      fix: `write url: \${DATABASE_URL} in ${shown}, and set DATABASE_URL on the replica (its own environment, on the service); keep the URL here in .env` };
  }

  const generated = readGenerated(p.folder, p.root);
  for (const g of [...generated.definitions, ...generated.refused]) read.push(path.resolve(p.root, g.file));
  const warnings = generated.refused.flatMap((g) => g.refusals.map((r) => refusalText(g.file, r)));

  const roles = readRoles(p.folder, p.root);
  if (roles !== null && "message" in roles) return roles;
  if (roles !== null) {
    read.push(rolesFile(p.folder));
    // the tables the sources file names and the generated tables, as the start holds the roles to them — their columns
    // are the database's, which a deploy does not read: the replica's start holds them
    const named = [...src.tables.map((e) => ({ source: e.table, columns: null })),
      ...[...generated.definitions, ...generated.refused].map((g) => ({ source: g.name, columns: [], pending: true as const }))];
    const problems = roleProblems(roles, named);
    if (problems.length) return rolesFailure(roles.file, p.root, problems);
  }
  return { warnings, read };
}

const bytes = (n: number): string => `${n.toLocaleString("en-US")} bytes`;

/** A file refused, with the way out. */
const refuse = (message: string, why: string, fix: string): Failure => ({ message, code: "refused", why, fix });

/**
 * THE PROJECT'S OWN FOLDER, or why a deploy sends nothing from it: its files must be a folder strictly inside the
 * project's root (`folderPlace`, src/cli/project.ts, the one authority, which `mason init` asks too). Its root itself
 * (`"folder": "."`, mason init --folder .) is the application's folder, and anything outside the root (`..`, `../app`,
 * an absolute path, a link that leaves it) is anyone's: a deploy would send every .yml and .yaml there. Found with no
 * `.mason/` (`theProjectFolder`), the folder is the root's own `mason/`, held to the same rule: a `mason/` that is a link
 * out of the root is outside it. Fail closed: asked before any of those files is read.
 */
export function ownFolderRefusal(p: ProjectFolder): Failure | null {
  const place = folderPlace(p.root, p.folder);
  if (place.place === "inside") return null;
  if (p.config === null) {
    // no config names it: the root's mason/, which can only be outside (a link that leaves the root) or unresolvable
    const shown = `${shownPath(p.root, p.folder)}/`;
    const fix = `make ${shown} a folder of its own inside ${p.root}, holding the project's files, rather than a link`;
    return place.place === "unknown"
      ? refuse(`this project's files cannot be found: ${shown} cannot be resolved`, place.why, fix)
      : refuse(`this project's files are outside its folder (${shown} leads out of ${p.root})`,
        `a deploy sends every .yml and .yaml under the project's files, and outside ${p.root} that is anyone's`, fix);
  }
  const config = shownPath(p.root, p.config.file);
  // the config's value as it is written, bounded (a path may be long)
  const named = JSON.stringify(p.config.folder.length > 200 ? `${p.config.folder.slice(0, 200)}…` : p.config.folder);
  const fix = `move mason.yml, roles.yml, sources/ and generated_tables/ into a folder of their own inside ${p.root} (${PROJECT_FOLDER}/), and set "folder": "${PROJECT_FOLDER}" in ${config}`;
  // a place that cannot be told is refused, saying it could not tell (fail closed), never thrown
  if (place.place === "unknown") {
    return refuse(`this project's files cannot be found: ${config} names "folder": ${named}, which cannot be resolved`, place.why,
      `set "folder" in ${config} to the project's folder, a folder of its own inside ${p.root} (${PROJECT_FOLDER}, as mason init writes it)`);
  }
  return place.place === "root"
    ? refuse("this project's files are its folder's own (mason init --folder .), beside the application's",
      "a deploy sends every .yml and .yaml under the project's files, and here that is every one of the application's", fix)
    : refuse(`this project's files are outside its folder (${config} names ${named}, which is ${p.folder.length > 300 ? `${p.folder.slice(0, 300)}…` : p.folder})`,
      `a deploy sends every .yml and .yaml under the project's files, and outside ${p.root} that is anyone's`, fix);
}

/**
 * THE FILES A DEPLOY SENDS: `projectFiles` of the project folder, each read and held to the contract's bounds, and
 * every file the check read among them. A Failure naming the file and the bound otherwise.
 */
export function deployFiles(p: ProjectFolder, read: readonly string[]): DeployFile[] | Failure {
  const folder = p.folder, shownFolder = `${shownPath(p.root, folder)}/`;
  // never a file of a folder that is not the project's own, whoever calls this (deploy() asks first, before the check)
  const own = ownFolderRefusal(p);
  if (own !== null) return own;
  let list: string[], realFolder: string;
  try { list = projectFiles(folder); realFolder = fs.realpathSync(folder); }
  catch (e) { return { message: `the project's files in ${shownFolder} cannot be listed`, code: "failed", why: (e as Error).message, fix: "make the folder readable, then mason deploy again" }; }
  if (list.length > MAX_FILES) return refuse(`${shownFolder} has ${list.length} project files, over the ${MAX_FILES} a deploy sends`, "a project file is any .yml or .yaml under it", `move the files Mason does not read out of ${shownFolder}`);
  const files: DeployFile[] = [];
  let total = 0;
  for (const file of list) {
    const shown = shownPath(p.root, file);
    const rel = path.relative(folder, file).split(path.sep).join("/");
    const parts = rel.split("/");
    if (rel.length > MAX_PATH || !parts.every((s) => PATH_SEGMENT.test(s))) {
      return refuse(`${shown}: its path is not one a deploy sends`, `each part of a path is letters, digits, ., _ and -, starting with a letter, a digit or _, and the path at most ${MAX_PATH} characters`, "rename it (a generated table's file is named for its table)");
    }
    let real: string, st: fs.Stats;
    try { real = fs.realpathSync(file); st = fs.statSync(real); }
    catch (e) { return { message: `${shown} cannot be read`, code: "failed", why: (e as Error).message, fix: "make it readable, or move it out of the project folder" }; }
    const inside = path.relative(realFolder, real);
    if (inside === "" || inside.startsWith("..") || path.isAbsolute(inside)) {
      return refuse(`${shown} is a symbolic link to ${real}, outside the project folder`, "a deploy sends the project folder's own files, and never follows a link out of it", `put the file itself in ${shownFolder}, or remove the link`);
    }
    if (!st.isFile()) return refuse(`${shown} is not a file`, "a project file is a regular file", `move it out of ${shownFolder}`);
    if (st.size > MAX_FILE_BYTES) return refuse(`${shown} is ${bytes(st.size)}, over the ${bytes(MAX_FILE_BYTES)} (256 KiB) a deploy sends of one file`, "a project's files name tables, columns and SQL: none is that large", `shorten it, or move it out of ${shownFolder} if Mason does not read it`);
    let buf: Buffer;
    try { buf = fs.readFileSync(real); }
    catch (e) { return { message: `${shown} cannot be read`, code: "failed", why: (e as Error).message, fix: "make it readable, or move it out of the project folder" }; }
    if (buf.length > MAX_FILE_BYTES) return refuse(`${shown} is ${bytes(buf.length)}, over the ${bytes(MAX_FILE_BYTES)} (256 KiB) a deploy sends of one file`, "it grew while it was read", "mason deploy again once it is written");
    let content: string;
    try { content = new TextDecoder("utf-8", { fatal: true }).decode(buf); }
    catch { return refuse(`${shown} is not UTF-8 text`, "a deploy sends each file as UTF-8 text, as Mason reads it", "save it as UTF-8"); }
    total += buf.length;
    files.push({ path: rel, size: buf.length, sha256: createHash("sha256").update(buf).digest("hex"), content });
  }
  if (total > MAX_TOTAL_BYTES) {
    const largest = [...files].sort((a, b) => b.size - a.size).slice(0, 3).map((f) => `${f.path} ${bytes(f.size)}`).join(", ");
    return refuse(`the project's files are ${bytes(total)} in all, over the ${bytes(MAX_TOTAL_BYTES)} (1 MiB) a deploy sends`, `the largest: ${largest}`, `move the files Mason does not read out of ${shownFolder}`);
  }
  // every file the check read is sent: one read through a linked folder, which the list does not follow, would be
  // checked here and missing on the replica
  const sent = new Set(list.map((f) => path.resolve(f)));
  const missing = read.filter((f) => !sent.has(path.resolve(f)));
  if (missing.length) {
    return refuse(`${shownPath(p.root, missing[0]!)} is read by Mason, and is not among the files a deploy sends`, "a folder of the project is a symbolic link, which a deploy does not follow",
      `replace the link with the folder itself, inside ${shownFolder}`);
  }
  return files;
}

/** The code of a deploy's failure when the service refused it for removing a table whose removal was not confirmed. */
export const UNCONFIRMED = "unconfirmed_removal";

/** A deploy's phase within its status: a closed set, each said in the CLI's own words (never the service's text). */
export const PHASES = {
  checking: "Mason on the replica checks the files",
  writing: "the files are written on the replica",
  restarting: "Mason on the replica restarts on them",
  syncing: "the tables the files add have their first sync",
} as const;
type Phase = keyof typeof PHASES;
/** The phases each status may carry; a phase beside any other status is outside the contract. */
const PHASES_OF: Partial<Record<Status, readonly Phase[]>> = { applying: ["checking", "writing"], starting: ["restarting", "syncing"] };

/** The deploy as the service says it (docs/HOSTED-API.md), its status and phase each one of the contract's closed set.
 *  `removal`: when the service refused it as `unconfirmed_removal`, what its refusal says the deploy removes — the
 *  tables, `"unknown"` (it could not tell), or null (it says neither: an older service); else null. */
export interface DeployState { id: string; status: Status; phase: Phase | null; createdAt: string; finishedAt: string | null; failure: Failure | null; removal: { removes: TableSize[] | "unknown" | null } | null;
  /** when the service refused it as `disk_short`: the tables its refusal says likely won't fit on the replica's disk,
   *  as numbers (null: it says none, an older service); else null */
  disk: { shortages: DiskFit[] | null } | null }

/** What a deploy says was confirmed of its removals (`confirmed` in the POST's body): the tables named, and, only on a
 *  service's refusal that could not tell which, `any` — every synced table the deploy removes may be dropped; and
 *  `disk`, that it syncs tables that likely won't fit on the replica's disk (its plan said so, or a `disk_short`
 *  refusal), which a person or --yes confirmed. */
export interface Confirmed { removed: string[]; any?: true; disk?: true }

const obj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * `{ deploy: { … } }` held to its shape, the id this command asked for (or, for the POST's answer, one in `DEPLOY_ID`'s
 * grammar, since it goes into the next request's path); null when it is not that shape. Nothing in it steers the CLI:
 * the status and the phase are each one of a closed set, and a refusal's or a failure's words are one line each, its code
 * the CLI's own (`refused`, `failed`, by the status), the service's kept in `why`, and its next step `again`, the CLI's:
 * the service's `next` is never read.
 */
export function deployStateOf(json: unknown, id: string | null, secrets: readonly string[], again: NextStep[]): DeployState | null {
  if (!obj(json) || !obj(json.deploy)) return null;
  const d = json.deploy;
  // BEFORE ANY GRAMMAR, every string of the answer, each key included, to the exact test (src/cli/hosted.ts
  // `carriesNoSecret`, issue 627: an id its grammar took was the token whole, and printed): the id, the status, the
  // phase, the times, the failure's code, a key outside the shape. A failure's words alone are left to its mask
  // (`failureShape`), as every failure's are.
  const words = obj(d.failure) ? { ...json, deploy: { ...d, failure: { ...d.failure, message: null, why: null, fix: null } } } : json;
  if (!carriesNoSecret(words, secrets)) return null;
  if (typeof d.id !== "string" || !DEPLOY_ID.test(d.id) || (id !== null && d.id !== id)) return null;
  if (typeof d.status !== "string" || !(STATUSES as readonly string[]).includes(d.status)) return null;
  const status = d.status as Status;
  let phase: Phase | null = null;
  if (d.phase !== undefined && d.phase !== null) {
    if (typeof d.phase !== "string" || !(PHASES_OF[status] ?? []).includes(d.phase as Phase)) return null;
    phase = d.phase as Phase;
  }
  if (!isServiceTime(d.createdAt) || (d.finishedAt !== undefined && d.finishedAt !== null && !isServiceTime(d.finishedAt))) return null;
  // a refusal or a failure carries the failure shape (its code, message, why, fix and next in one object), and nothing else does
  let failure: Failure | null = null, removal: DeployState["removal"] = null, disk: DeployState["disk"] = null;
  if (status === "refused" || status === "failed") {
    if (!obj(d.failure)) return null;
    failure = failureShape(d.failure, secrets, status === "refused"
      // (unconfirmed_removal is the service's refusal, never Mason's: docs/HOSTED-API.md "What the deploy changes")
      ? { code: "refused", said: (c) => c === UNCONFIRMED || c === DISK_SHORT ? `the service said ${c}` : `Mason on the replica said ${c}`, next: again }
      : { code: "failed", said: (c) => `the service said ${c}`, next: again });
    if (failure === null) return null;
    // the service refused a removal not confirmed (an older CLI's deploy, or what the replica runs changed since the
    // plan was shown): the way out is the CLI's own, the plan shown again and the question asked
    if (status === "refused" && d.failure.code === UNCONFIRMED) {
      if (again[0] !== undefined) failure = { ...failure, fix: `${again[0][0]} again: it shows what the deploy removes and asks for it to be confirmed (or add --yes, where no person is asked)` };
      // what it removes, as the refusal names it (the names already put to the exact test above): one that does not hold
      // is outside the contract, never a list half read
      const removes = heldRemoves(d.failure.removes, secrets);
      if (removes === null) return null;
      removal = { removes: removes ?? null };
    } else if (d.failure.removes !== undefined) return null;
    // the service refused a table that likely won't fit on the replica's disk, not confirmed: the tables and their
    // numbers as it names them (one that does not hold is outside the contract), confirmed as the plan's are
    if (status === "refused" && d.failure.code === DISK_SHORT) {
      if (again[0] !== undefined) failure = { ...failure, code: DISK_SHORT, fix: `${again[0][0]} again: it shows the tables that likely won't fit and asks for them to be confirmed (or add --yes, where no person is asked)` };
      const shortages = heldShortages(d.failure.shortages, secrets);
      if (shortages === null) return null;
      disk = { shortages: shortages ?? null };
    } else if (d.failure.shortages !== undefined) return null;
  } else if (d.failure !== undefined && d.failure !== null) return null;
  return { id: d.id, status, phase, createdAt: d.createdAt, finishedAt: typeof d.finishedAt === "string" ? d.finishedAt : null, failure, removal, disk };
}

/** A status for a person, its phase beside it. */
const STATUS_WORDS: Record<Status, string> = {
  queued: "Queued: waiting for its turn on the replica",
  applying: "Applying: Mason on the replica checks and takes the files",
  starting: "Starting: Mason on the replica starts on the new files",
  running: "Running: the replica runs the new files",
  refused: "Refused by Mason on the replica",
  failed: "The deploy failed",
};
const NEXT_AGAIN = (r: Replica): NextStep[] => [[`mason deploy --replica ${replicaText(r)}`, "deploy again, after the next edit"]];

/**
 * THE REPLICA'S STATE, as a `503` or a `409` to the POST may carry it (`{ replica: { state } }`, docs/HOSTED-API.md):
 * one of a closed set, said in the CLI's words, never the service's text; null when it carries none, or another.
 * `503`: a replica being made (`checking`, `creating`), or `ready` with the machine it runs on not connected just now —
 * a wait, and the deploy is sent again. `409`: a replica that cannot take one (`failed`, `deleting`) — refused,
 * never sent again. A deleted replica is no state here: its name is freed, and the service answers it `404`.
 */
export const WAITING_STATES = {
  checking: "is being checked (Mason checks its database)",
  creating: "is being created",
  ready: "is ready, and the machine it runs on is not connected just now",
} as const;
export const REFUSED_STATES = {
  failed: "failed: its creation did not finish",
  deleting: "is being deleted",
} as const;
function replicaStateOf<K extends string>(json: unknown, states: Record<K, string>): K | null {
  if (!obj(json) || !obj(json.replica) || typeof json.replica.state !== "string") return null;
  return Object.hasOwn(states, json.replica.state) ? json.replica.state as K : null;
}
/** A wait, as a person reads it: whole seconds, then minutes and seconds. */
const waited = (ms: number): string => { const n = Math.floor(ms / 1000); return n < 60 ? `${n} s` : `${Math.floor(n / 60)} min ${n % 60} s`; };
/**
 * WHETHER NO STRING OF AN ANSWER, ITS WORDS INCLUDED, CARRIES THE TOKEN OR ITS SHAPE: each key and value read raw, as the
 * masks read the service's words (a stringified answer escapes control characters, whose letters would break the run
 * the test reads). Password shapes are not tested here: free text holds ordinary words. Called once `carriesNoSecret`
 * has held the answer to its depth.
 */
function wordsCarryNoSecret(json: unknown, secrets: readonly string[]): boolean {
  const stack: unknown[] = [json];
  while (stack.length) {
    const v = stack.pop();
    if (typeof v === "string") { if (carriesSecret(v, secrets, { passwords: false })) return false; continue; }
    if (typeof v !== "object" || v === null) continue;
    if (Array.isArray(v)) { stack.push(...v); continue; }
    for (const [k, x] of Object.entries(v)) { if (carriesSecret(k, secrets, { passwords: false })) return false; stack.push(x); }
  }
  return true;
}
const stateLine = (s: DeployState): string => `${STATUS_WORDS[s.status]}${s.phase ? ` (${PHASES[s.phase]})` : ""}`;

/** How large the answer to the replica's question may be: it carries the project the replica runs (1 MiB of files at
 *  most, each escaped in JSON) beside the replica. */
export const MAX_PROJECT_ANSWER = 8 * 1024 * 1024;
/**
 * A REPLICA SERVED AT ANOTHER ADDRESS (`Replica.service`): nothing was sent, and nothing is sent there by the CLI. The
 * way out is the person's: log in at that address and deploy with it set. Code `refused`, exit 1. The address is the
 * service's value, held to a real host (`serviceAddress`), and still written as a shell word where it is part of a line
 * to run (`shellWord`): a coding agent runs what it is given, so no service value is a command line unless it is inert.
 */
export function servedElsewhere(name: string, at: string, base: string): Failure {
  const word = shellWord(at);
  return { message: `${name} is served at ${at}, not at ${base}, so nothing was sent`, code: "refused",
    why: `the service at ${base} says another address serves ${name}, and mason deploy sends a project or a login only to the address you set`,
    fix: `run MASON_CLOUD_URL=${word} mason login, then run mason deploy again with MASON_CLOUD_URL=${word} set`,
    next: [[`mason replica status ${name}`, "where it is served"]] };
}

/** What the deploy changes on the replica, or why it cannot be shown. */
export interface Planned { plan: Plan | null; unknown: string | null }

/**
 * WHAT THE REPLICA RUNS NOW, asked once before anything is sent (docs/HOSTED-API.md "What the CLI checks before it sends
 * anything"): `GET /v1/replicas/{org}/{name}?project=1`. Its Mason decides the pin's check, its project the plan. Only a
 * 200 this CLI reads whole decides either: one it cannot read, a service that says neither, no answer or any other
 * status cannot tell — the pin is left to the replica's image, the plan said unknown with why, never guessed — and the
 * deploy goes on. But an answer that carries a secret, in any value (a file's text included) or the service's words, is
 * refused whole, as every answer is. And the address decides before anything else is read: a 421, or a `replica.service`
 * naming another origin (issue 1235), stops the deploy, and a `service` that is no origin refuses the answer whole. A
 * Failure: the pin's refusal, a replica served elsewhere, or such an answer.
 */
export async function replicaNow(service: Parameters<typeof call>[0], r: Replica, token: string, project: ProjectFolder, files: readonly DeployFile[]): Promise<Planned | Failure> {
  const secrets = [token], name = replicaText(r);
  const cannot = (why: string): Planned => ({ plan: null, unknown: why });
  const asked = await call(service, "GET", `/v1/replicas/${r.org}/${r.name}?project=1`, { token, maxBytes: MAX_PROJECT_ANSWER });
  if (isFailure(asked)) return cannot(`the service did not answer when asked what ${name} runs (${asked.message})`);
  // a 421: the service says this address does not serve the replica, so nothing is sent here; its words name the one that does
  if (asked.status === MISDIRECTED) return serviceFailure(asked, secrets) ?? unexpected(service, asked, "what the replica runs was asked for");
  if (asked.status !== 200) return cannot(`the service answered ${asked.status} when asked what ${name} runs`);
  const j = asked.json;
  if (j !== undefined && (!carriesNoSecret(wordless(j), secrets) || !wordsCarryNoSecret(j, secrets))) {
    return unexpected(service, asked, "what the replica runs was asked for");
  }
  // WHERE THE REPLICA IS SERVED (issue 1235), read on its own, whatever the rest of the answer holds: another origin
  // stops the deploy before anything is sent, and one that is no address refuses the answer whole (fail closed). It is
  // never followed: the project and the login never travel to an address the person did not set
  const said = obj(j) && obj(j.replica) ? j.replica.service : undefined;
  if (said !== undefined && said !== null) {
    const at = serviceAddress(said, secrets);
    if (at === null) return unexpected(service, asked, "what the replica runs was asked for");
    if (at !== service.base) return servedElsewhere(name, at, service.base);
  }
  const held = replicaAnswer(service, asked, r, secrets);
  if (held === null) return cannot(`this mason cannot read the service's answer about ${name} (an answer outside the contract it knows)`);
  // the replica's Mason: a project whose pin it would not run is refused here, naming both, before anything is sent
  const pin = readPin(project.folder);
  if (!("problem" in pin) && pin.pin !== null && held.replica.mason !== null) {
    const refusal = pinRefusal(r, held.replica.mason, pin.pin, shownPath(project.root, pin.file));
    if (refusal !== null) return refusal;
  }
  const running = heldProject(obj(j) ? j.project : undefined);
  if (running === undefined) return cannot(`the service does not say what ${name} runs now`);
  if (running === null) return cannot(`this mason cannot read the service's answer about what ${name} runs now`);
  const plan = planOf(files, running, secrets);
  return "problem" in plan ? cannot(plan.problem) : { plan, unknown: null };
}

/** What the deploy changes, as a person reads it: a heading, then a row a change (`  verb  what`); one line when it
 *  changes nothing, or when it cannot be shown (with why). `name` is the replica's, null when none is named. */
export function planLines(name: string | null, planned: Planned): string[] {
  const head = `What the deploy changes${name === null ? "" : ` on ${name}`}`;
  if (planned.plan === null) return [`${head} cannot be shown: ${planned.unknown}`];
  const rows = planRows(planned.plan);
  if (!rows.length) return [`${head}: none of its tables, generated tables, roles or pin`];
  const w = Math.max(...rows.map(([v]) => v.length));
  return [`${head}:`, ...rows.map(([v, what]) => `  ${v.padEnd(w)}  ${what}`)];
}

export async function deploy(argv: string[]): Promise<number> {
  const f = parseCommand(DEPLOY, argv);
  if (typeof f === "number") return f;
  const json = f.values.json === true;
  const dryRun = f.values["dry-run"] === true;
  if (f.positionals.length) return fail({ message: "it takes no argument", code: "usage", why: "the project is the folder's, the replica --replica's", usage: DEPLOY.usage }, { json });
  const timeoutText = typeof f.values.timeout === "string" ? f.values.timeout : DEFAULT_TIMEOUT;
  const timeout = parseDuration(timeoutText, { min: MIN_POLL_SECONDS, max: MAX_POLL_SECONDS });
  if ("problem" in timeout) return fail({ message: `--timeout ${timeout.problem}`, code: "usage", usage: DEPLOY.usage }, { json });
  const replica = replicaOf(typeof f.values.replica === "string" ? f.values.replica : undefined, DEPLOY.usage);
  if (replica !== null && isFailure(replica)) return fail(replica, { json });
  if (replica === null && !dryRun) {
    return fail({ message: "no replica named", code: "usage", why: "a deploy goes to one replica of the service",
      fix: `name it: mason deploy --replica <org>/<name>, or set ${REPLICA_ENV}=<org>/<name>`, usage: DEPLOY.usage }, { json });
  }
  const service = serviceOf();
  if (isFailure(service)) return fail(service, { json });

  // THE PROJECT, checked as a start checks it, offline; then its files
  // its files alone (needs: "files"): the nearest project's folder, or, with no .mason/ at or above, the nearest mason/
  const t = theProjectFolder(process.cwd());
  if ("problem" in t) return fail(t, { json });
  const project = t.project;
  // the project's own folder first: nothing of a folder that is not one is read, let alone sent
  const own = ownFolderRefusal(project);
  if (own !== null) return fail(own, { json });
  const checked = checkProject(project);
  if (isFailure(checked)) return fail(checked, { json });
  const files = deployFiles(project, checked.read);
  if (isFailure(files)) return fail(files, { json });
  const totalBytes = files.reduce((n, x) => n + x.size, 0);
  const listed = files.map(({ path: p, size, sha256 }) => ({ path: p, size, sha256 }));
  // --json carries each warning as one line (a string with no line break); a person reads its lines on stderr
  const base = { replica: replica === null ? null : replicaText(replica), service: service.base, folder: `${project.folder}${path.sep}`, files: listed, totalBytes,
    warnings: checked.warnings.map((w) => w.split("\n").map((l) => l.trim()).filter(Boolean).join(" ")) };
  if (!json) for (const w of checked.warnings) say(textEntry("  ! ", w).trimEnd());

  if (dryRun) {
    const next: NextStep[] = replica === null
      ? [["mason deploy --replica <org>/<name>", "send it to a replica"]]
      : [[`mason deploy --replica ${replicaText(replica)}`, "send it"]];
    // what it changes, when a replica is named and this machine is signed in to the service: asked as a deploy asks it
    let planned: Planned = { plan: null, unknown: "no replica is named (--replica <org>/<name>, signed in, shows it)" };
    if (replica !== null) {
      const tok = tokenFor(service, { asked: "what a deploy changes is asked", again: "mason deploy --dry-run" });
      if (isFailure(tok)) planned = { plan: null, unknown: tok.message };
      else {
        holdOutput({ command: "deploy", json, secrets: [tok] });
        const now = await replicaNow(service, replica, tok, project, files);
        if (isFailure(now)) return fail(now, { json });
        planned = now;
      }
    }
    if (json) { out(jsonText(DEPLOY, { dryRun: true, ...base, plan: planned.plan, planUnknown: planned.unknown, confirmed: null, deploy: null }, next)); return 0; }
    const w = Math.max(...files.map((x) => x.path.length)), sw = Math.max(...files.map((x) => bytes(x.size).length));
    // the files, then what they change (its heading and rows), then what to run next
    const st = outStyle();
    const report = reportText({
      headline: `Would send ${files.length} file${files.length === 1 ? "" : "s"} of ${project.folder}${path.sep}, ${bytes(totalBytes)}, ${replica === null ? `to ${service.base} (no replica named)` : `to ${replicaText(replica)} on ${service.base}`}; nothing was sent`,
      details: files.map((x): [string, string] => [x.path.padEnd(w), `${bytes(x.size).padStart(sw)}   sha256 ${x.sha256}`]),
    }, st);
    out(withEnd(`${report}\n${strict(planLines(replica === null ? null : replicaText(replica), planned).join("\n"), st)}`, { next }, st));
    return 0;
  }
  const r = replica!;
  const token = tokenFor(service, { asked: "a deploy is sent", again: "mason deploy" });
  if (isFailure(token)) return fail(token, { json });
  // from here every byte written is put to the exact test against the token (src/cli/output-gate.ts)
  holdOutput({ command: "deploy", json, secrets: [token] });
  const secrets = [token];
  const where = `/v1/replicas/${r.org}/${r.name}/deploys`;
  const started = Date.now();
  // the clock of a send and its wait: started again for the one resend, once a person (or --yes) confirmed it
  let deadline = started + timeout.seconds * 1000;

  const s = errStyle();
  // a spinner turns only on a terminal wide enough for a label beside its frame; else each line is said once, as on a pipe
  const terminal = !json && process.stderr.isTTY === true && clipped("x") !== null;
  const steps = stepRenderer({ line: say, live: terminal ? process.stderr : null, style: s });
  const name = replicaText(r);
  const statusStep: NextStep = [`mason replica status ${name}`, "the replica's state"];

  // WHAT THE REPLICA RUNS NOW: the pin's check, then what the deploy changes there, shown before anything is sent
  const planned = await replicaNow(service, r, token, project, files);
  if (isFailure(planned)) return fail(planned, { json });
  if (!json) for (const line of planLines(name, planned)) say(line);
  // A TABLE THE REPLICA SYNCS, REMOVED: its synced data is dropped, and a re-sync reads every row from the source again, so it
  // is confirmed — typed back by a person at a terminal, else --yes on the line; never asked about an added one
  const removed = planned.plan?.tables.removed ?? [];
  const yes = f.values.yes === true;
  const words = removalWords(name);
  if (removed.length && !yes) {
    if (!canAsk(json)) return fail(words.unconfirmed(removed, "nothing was sent"), { json });
    say(words.question(removed));
    if (!await typedBack(name)) return fail(words.mistyped, { json });
  }
  // A TABLE THAT LIKELY WON'T FIT ON THE REPLICA'S DISK (src/duck/disk-fit.ts): said in the plan, and confirmed the same
  // way before anything is sent — typed back at a terminal, else --yes. The service is not asked to check it: a sync that
  // runs short of disk stops before the disk fills
  const short = planned.plan?.diskShort ?? [];
  const disk = diskWords(name);
  if (short.length && !yes) {
    if (!canAsk(json)) return fail(disk.unconfirmed(short), { json });
    say(disk.question(short));
    if (!await typedBack(name)) return fail(disk.mistyped, { json });
  }

  // THE DEPLOY, SENT: 201 and its id, else the service's failure as it worded it. A 503 (the replica is being made, or
  // its machine is not connected; or the service is full) or a 429 (too many deploys at once) says NO deploy was made:
  // the same body is sent again after the wait it asks (`Retry-After`, else RESEND_MS), within --timeout. No other
  // answer is ever sent again: a POST that may have made a deploy would make a second.
  // the tables whose removal was confirmed, as the plan named them: a service refuses a deploy that would remove one
  // this list lacks (an older CLI's, or a plan that went stale), so nothing skips the question
  let confirmed: Confirmed | null = removed.length ? { removed: removed.map((x) => x.table) } : null;
  // and the tables that likely won't fit, confirmed above: a service refuses such a deploy without it (`disk_short`)
  if (short.length) confirmed = { ...(confirmed ?? { removed: [] }), disk: true };
  // ONE RESEND AT MOST (round 1): a service that refused the deploy as unconfirmed_removal, naming what it removes (or
  // that it could not tell), took nothing — the refused deploy is final, the replica runs what it ran — so a new POST,
  // its removal confirmed as the refusal named it, is a new deploy; a second refusal is said as it came
  send: for (let round = 0; ; round++) {
    const body = { files: files.map(({ path: p, sha256, content }) => ({ path: p, sha256, content })), client: { version: version() },
      ...(confirmed !== null ? { confirmed } : {}) };
    let waitSaid = "", waitSaidAt = 0, waitLine: string | null = null;
    let sent = await call(service, "POST", where, { token, json: body });
    while (!isFailure(sent) && (sent.status === 503 || sent.status === 429)) {
      const asked: Answer = sent;
      // nothing of a wait's answer is printed but its status and the replica's state (in the CLI's words); still, an
      // answer that carries the token anywhere but a failure's words is refused whole, as every answer is
      const j = asked.json;
      const keys = obj(j) && obj(j.error) ? { ...j, error: { ...j.error, message: null, why: null, fix: null } } : j;
      if (!carriesNoSecret(keys, secrets)) {
        if (terminal && waitLine !== null) steps.fail(waitLine);
        return fail(unexpected(service, asked, "a deploy was sent"), { json });
      }
      const st = asked.status === 503 ? replicaStateOf(j, WAITING_STATES) : null;
      const reason = asked.status === 429 ? "too many deploys are being sent at once"
        : st !== null ? `${name} ${WAITING_STATES[st]}` : "the service cannot take a deploy just now";
      const resendAt = Date.now() + (asked.retryAfter !== null ? asked.retryAfter * 1000 : RESEND_MS);
      for (;;) {
        waitLine = `Waiting to send the deploy: ${reason} (HTTP ${asked.status}); waited ${waited(Date.now() - started)}`;
        if (terminal) steps.relabel(clipped(waitLine)!);
        else if (!json) {
          // a line when what it waits on changes, and every 30 s while it does not (`sayAgain`, as mason wait says its block)
          const what = waitLine.replace(/; waited .*$/, "");
          if (sayAgain(what, waitSaid, waitSaidAt, Date.now())) { say(`  ${waitLine}`); waitSaid = what; waitSaidAt = Date.now(); }
        }
        const left = Math.min(resendAt, deadline) - Date.now();
        if (left <= 0) break;
        await sleep(Math.min(TICK_MS, left));
      }
      if (Date.now() >= deadline) {
        if (terminal) steps.fail(waitLine);
        return fail({ message: `the deploy to ${name} was not sent within ${timeout.every}`, code: "timeout",
          why: `the service asked to wait: ${reason} (HTTP ${asked.status}); no deploy was made`,
          fix: `mason deploy again once ${name} is ready (mason replica status ${name} says its state); a longer wait is --timeout 30m`,
          next: [statusStep, [`mason deploy --replica ${name}`, "deploy again"]] }, { json });
      }
      sent = await call(service, "POST", where, { token, json: body });
    }
    if (terminal && waitLine !== null) steps.done(waitLine);
    if (isFailure(sent)) {
      return fail({ ...sent, why: `${sent.why ?? ""}${sent.why ? "; " : ""}whether the deploy was made is not known`,
        fix: `${sent.fix ?? "check this machine is online"}, then mason deploy again (a deploy still running is refused as busy)` }, { json });
    }
    if (sent.status !== 201) {
      // a 409 that names the replica's state: it cannot take a deploy (failed, being deleted), never sent again;
      // the next step is the replica's status, the CLI's own (never the generic "mason login")
      const refused = sent.status === 409 ? replicaStateOf(sent.json, REFUSED_STATES) : null;
      // a 404: no such replica, a deleted one included (its name is freed): the organisation's replicas, never mason login
      const notFound = (st: number): NextStep[] => st === 404
        ? [[`mason replica list ${r.org}`, "the organisation's replicas: this one was deleted, or never existed"]] : serviceNext(st);
      if (refused === null) return fail(serviceFailure(sent, secrets, notFound) ?? unexpected(service, sent, "a deploy was sent"), { json });
      const f = serviceFailure(sent, secrets, () => [statusStep]);
      if (f === null) return fail(unexpected(service, sent, "a deploy was sent"), { json });
      return fail({ ...f, why: `${name} ${REFUSED_STATES[refused]}; ${f.why}`,
        fix: f.fix ?? `a replica takes a deploy only once it is ready: mason replica status ${name} says its state` }, { json });
    }
    // what to run after a refused or failed deploy: the CLI's own step, never one the service names
    const again: NextStep[] = [[`mason deploy --replica ${name}`, "deploy again, once what it says is fixed"]];
    const first = deployStateOf(sent.json, null, secrets, again);
    if (first === null || first.status !== "queued") return fail(unexpected(service, sent, "a deploy was sent"), { json });
    const id = first.id;
    if (!json) say(`Sent ${files.length} file${files.length === 1 ? "" : "s"} (${bytes(totalBytes)}) to ${name} on ${service.base}: deploy ${id}`);

    // THE WAIT: a line when the state changes (and every 30 s while it does not), a spinner beside it on a terminal
    let state = first, said = "", saidAt = 0, unsure: string | null = null, unsureSaid: string | null = null;
    const show = (line: string): void => {
      if (json) return;
      // on a terminal: the step that ends is said whole (a line the CLI breaks), the one that turns cut to one line
      if (terminal) { if (line !== said) { if (said !== "") steps.done(said); steps.begin(clipped(line)!); said = line; } return; }
      if (sayAgain(line, said, saidAt, Date.now())) { say(`  ${line}`); said = line; saidAt = Date.now(); }
    };
    show(stateLine(state));
    let waitMs = sent.retryAfter !== null ? sent.retryAfter * 1000 : POLL_MS;
    const ended = (error: Failure | null): number => {
      const value = { dryRun: false, ...base, plan: planned.plan, planUnknown: planned.unknown, confirmed, deploy: { id, status: state.status, phase: state.phase, createdAt: state.createdAt, finishedAt: state.finishedAt } };
      if (json) {
        if (error === null) { out(jsonText(DEPLOY, value, NEXT_AGAIN(r))); return 0; }
        out(jsonText(DEPLOY, { ...value, error: errorJson(error) }, error.next ?? []));
        return exitOf(error);
      }
      // the step it ended on: the outcome's own line when it has one, else (a timeout, an answer outside the contract) the last
      const line = FINAL.has(state.status) ? stateLine(state) : null;
      // (on a terminal the step turning is ticked and the outcome is a line of its own; a refusal replaces the step it ended)
      if (terminal) {
        if (error === null) { if (line !== null && line !== said) { steps.done(said); steps.begin(clipped(line)!); said = line; } steps.done(said); }
        else steps.fail(line ?? said);
      }
      else if (line !== null && line !== said) say(`  ${line}`);
      if (error !== null) return fail(error, { json: false });
      out(reportText({ headline: `Deployed to ${replicaText(r)}: the replica runs it`,
        details: [["deploy", id], ["service", service.base], ["folder", `${project.folder}${path.sep}`], ["files", `${files.length} (${bytes(totalBytes)})`], ["took", `${Math.max(1, Math.round((Date.now() - started) / 1000))} s`]],
        next: NEXT_AGAIN(r) }, outStyle()));
      return 0;
    };
    /**
     * THE SERVICE REFUSED A REMOVAL NOT CONFIRMED, naming the tables (or saying it could not tell): they are said, then
     * confirmed as before a send — the replica's name typed back at a terminal, else --yes — and what is confirmed is
     * returned for the one resend: exactly the tables named, or, where it could not tell, `any`. Else the exit.
     */
    const confirmAgain = async (removes: TableSize[] | "unknown"): Promise<Confirmed | number> => {
      const any = removes === "unknown";
      if (!yes && !canAsk(json)) {
        const refusal = any ? words.unknown(id) : words.unconfirmed(removes, `the service did not take deploy ${id}`);
        return ended(refusal);
      }
      // the refused deploy's step ends here, as an outcome's does; then what it removes, and the question or --yes
      if (terminal) steps.fail(stateLine(state));
      else if (!json && stateLine(state) !== said) say(`  ${stateLine(state)}`);
      const what = any ? `it could not tell which tables ${name} syncs the deploy removes` : `not every table the deploy removes was confirmed; it removes ${removedText(removes)}`;
      if (yes) {
        if (!json) say(`The service did not take deploy ${id}: ${what}; --yes ${any ? "accepts any removal" : "confirms them"}: sending the deploy again`);
      } else {
        say(`The service did not take deploy ${id}: ${what}.`);
        say(any ? words.anyQuestion : words.question(removes));
        if (!await typedBack(name)) return fail(words.mistyped, { json });
      }
      return any ? { removed: confirmed?.removed ?? [], any: true } : { removed: removes.map((t) => t.table) };
    };
    /**
     * THE SERVICE REFUSED TABLES THAT LIKELY WON'T FIT ON THE REPLICA'S DISK (`disk_short`, naming them with their
     * numbers): said, then confirmed as the plan's are — typed back at a terminal, else --yes — and the one resend
     * carries `confirmed.disk`. Else the exit, its code disk_short.
     */
    const confirmDisk = async (shortages: DiskFit[]): Promise<Confirmed | number> => {
      if (!yes && !canAsk(json)) return ended({ ...disk.unconfirmed(shortages), message: `the service did not take deploy ${id}: it syncs ${shortages.length === 1 ? "a table" : `${shortages.length} tables`} that likely won't fit on ${name}'s disk` });
      if (terminal) steps.fail(stateLine(state));
      else if (!json && stateLine(state) !== said) say(`  ${stateLine(state)}`);
      if (yes) { if (!json) say(`The service did not take deploy ${id}: it syncs tables that likely won't fit on ${name}'s disk; --yes confirms them: sending the deploy again`); }
      else {
        say(`The service did not take deploy ${id}.`);
        say(disk.question(shortages));
        if (!await typedBack(name)) return fail(disk.mistyped, { json });
      }
      return { ...(confirmed ?? { removed: [] }), disk: true };
    };
    for (;;) {
      if (FINAL.has(state.status)) {
        if (state.status === "running") return ended(null);
        if (state.disk !== null && state.disk.shortages !== null && round === 0) {
          const again = await confirmDisk(state.disk.shortages);
          if (typeof again === "number") return again;
          confirmed = again;
          deadline = Date.now() + timeout.seconds * 1000;
          continue send;
        }
        const removal = state.removal;
        if (removal !== null && removal.removes !== null && round === 0) {
          const again = await confirmAgain(removal.removes);
          if (typeof again === "number") return again;
          confirmed = again;
          deadline = Date.now() + timeout.seconds * 1000;
          continue send;
        }
        // a service that names no table, and a plan this mason could not show: deploying again asks nothing, so the way
        // out is the sources file's
        if (removal !== null && removal.removes === null && planned.plan === null) {
          return ended({ ...state.failure!, fix: `the service did not say which tables, and what ${name} runs cannot be shown here: keep in the sources file each table its message names; a service that names them in its refusal lets mason deploy ask to confirm their removal` });
        }
        // Mason on the replica refused it, or it failed: its words as they came, never re-worded; its code the CLI's (exit 1)
        return ended(state.failure!);
      }
      const left = deadline - Date.now();
      if (left <= 0) {
        return ended({ message: `deploy ${id} to ${replicaText(r)} did not finish within ${timeout.every}`, code: "timeout",
          why: unsure !== null ? `the service could not say how it is going: ${unsure}` : `it was last: ${stateLine(state)}`,
          fix: `nothing was stopped, and it may still finish: the service's web app shows deploy ${id} of ${replicaText(r)}, as GET ${where}/${id} does (the hosted API); a longer wait is --timeout 30m`,
          next: [] });
      }
      await sleep(Math.min(waitMs, left));
      const a = await call(service, "GET", `${where}/${id}`, { token, maxBytes: MAX_DEPLOY_ANSWER });
      waitMs = POLL_MS;
      // an answer past even that bound came, and cannot be read: an outcome not known, never a wait to time out on
      if (isFailure(a) && tooLarge(a)) {
        return ended({ ...a, fix: `what deploy ${id} did is not known here: the service's web app shows it, as GET ${where}/${id} does (the hosted API)`, next: [] });
      }
      // an answer that cannot say how it goes is a wait, never an outcome: the timeout bounds it
      if (isFailure(a) || a.status === 429 || a.status >= 500) {
        unsure = isFailure(a) ? serviceText(`${a.message}${a.why ? ` (${a.why})` : ""}`, 300, secrets) : `${a.what} answered ${a.status}`;
        if (!isFailure(a) && a.retryAfter !== null) waitMs = a.retryAfter * 1000;
        // on a terminal a note above the turning step, which goes on (the step is not over); elsewhere the step's line again
        if (terminal) { if (unsure !== unsureSaid) steps.print(s.dim(`  the service could not say more just now (${unsure}): asking again`)); unsureSaid = unsure; }
        else show(`${stateLine(state)}; the service could not say more just now (${unsure}): asking again`);
        continue;
      }
      if (a.retryAfter !== null) waitMs = a.retryAfter * 1000;
      // a refusal of the question (the token revoked meanwhile, the replica gone) is the service's, as it worded it
      if (a.status !== 200) return ended(serviceFailure(a, secrets) ?? unexpected(service, a, "the deploy's state was asked for"));
      const now = deployStateOf(a.json, id, secrets, again);
      if (now === null) return ended(unexpected(service, a, "the deploy's state was asked for"));
      state = now; unsure = null; unsureSaid = null;
      if (!FINAL.has(state.status)) show(stateLine(state));
    }
  }
}

/** THE WORDS OF A REMOVAL'S CONFIRMATION, for a plan's removal and for a service's refusal alike: the question, the
 *  refusal where no person is asked, and the answer to a name mistyped. */
/** What a deploy says of the tables it syncs whole that likely won't fit on the replica's disk: the question, the
 *  refusal where no person is asked, and a name typed wrong. Each table's own words are src/duck/disk-fit.ts's. */
function diskWords(name: string) {
  const each = (short: readonly DiskFit[]): string => short.map((f) => { const w = diskShortWords(f); return `${w.message}. ${w.why}`; }).join(" ");
  return {
    // (a line begins with the CLI's own words, never a name the service gave)
    question: (short: readonly DiskFit[]): string => `The deploy syncs ${short.length === 1 ? "a table" : `${short.length} tables`} that likely won't fit on ${name}'s disk. ${each(short)} Type ${name} to deploy anyway, anything else to keep ${name} as it is.`,
    unconfirmed: (short: readonly DiskFit[]): Failure => ({
      message: `the deploy syncs ${short.length === 1 ? "a table" : `${short.length} tables`} that likely won't fit on ${name}'s disk: nothing was sent`, code: DISK_SHORT,
      why: `${each(short)} Such a deploy is confirmed at a terminal, or with --yes.`,
      fix: `choose fewer columns in the sources file, or give ${name} more disk; or deploy anyway, since a sync that runs short of disk stops before the disk fills: mason deploy --replica ${name} --yes`,
      next: [[`mason deploy --replica ${name} --yes`, "deploy anyway"]] }),
    mistyped: { message: `nothing was deployed to ${name}: what was typed is not its name`, code: "refused",
      why: "a deploy that syncs a table that likely won't fit on the replica's disk is confirmed by typing the replica's name back exactly (nothing trimmed, nothing re-cased)",
      fix: `run it again and type ${name}; where no person is asked, mason deploy --replica ${name} --yes`, next: [[`mason deploy --replica ${name}`, "ask again"]] } satisfies Failure,
  };
}

function removalWords(name: string) {
  return {
    question: (removed: readonly TableSize[]): string => `Removing ${removed.length === 1 ? "a table" : `${removed.length} tables`} from ${name} drops ${removed.length === 1 ? "its" : "their"} synced data, and syncing ${removed.length === 1 ? "it" : "one"} again is a new first sync, reading every row from the source. Type ${name} to deploy, anything else to keep ${name} as it is.`,
    anyQuestion: `Any synced table this deploy removes will be dropped, and syncing one again is a new first sync, reading every row from the source. Type ${name} to deploy, anything else to keep ${name} as it is.`,
    unconfirmed: (removed: readonly TableSize[], said: string): Failure => {
      const these = removed.length === 1 ? "it" : "them";
      return { message: `the deploy removes ${removed.length} table${removed.length === 1 ? "" : "s"} ${name} syncs: ${removedText(removed)}`, code: "refused",
        why: `of a removed table, ${RESYNC}: such a deploy is confirmed at a terminal, or with --yes; ${said}`,
        fix: `if ${removed.length === 1 ? "it is" : "they are"} meant to go: mason deploy --replica ${name} --yes; if not, add ${these} back to the sources file`,
        next: [[`mason deploy --replica ${name} --yes`, `deploy, removing ${these}`]] };
    },
    unknown: (id: string): Failure => ({ message: `the service could not tell which tables ${name} syncs the deploy removes, and did not take deploy ${id}`, code: "refused",
      why: "such a deploy goes ahead only once any removal is accepted, at a terminal or with --yes: any synced table it removes is dropped, and syncing one again is a new first sync, reading every row from the source",
      fix: `if any table it removes may go: mason deploy --replica ${name} --yes; if not, keep in the sources file every table ${name} syncs`,
      next: [[`mason deploy --replica ${name} --yes`, "deploy, accepting any removal"]] }),
    mistyped: { message: `nothing was deployed to ${name}: what was typed is not its name`, code: "refused",
      why: "a deploy that removes a table the replica syncs is confirmed by typing the replica's name back exactly (nothing trimmed, nothing re-cased)",
      fix: `run it again and type ${name}; where no person is asked, mason deploy --replica ${name} --yes`, next: [[`mason deploy --replica ${name}`, "ask again"]] } satisfies Failure,
  };
}
