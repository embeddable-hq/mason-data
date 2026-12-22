/**
 * THE COMMAND × STATE MATRIX (item 3 of a retrospective): every `mason`
 * command, run as a real process in every state a project can be in, answers in the failure shape or succeeds — never a
 * stack, never a hang, never prose under --json. Four bugs of two days were a command meeting a state nobody had run it in
 * (`mason query` before the service existed printed a stack; an empty folder reused an older project; …), each found by a
 * person. This is where they are found first.
 *
 * The states a run is not needed for are tests/cli-state-matrix.test.ts's (offline, in npm test); the states with a run
 * up are a run against a real Postgres (no integration test yet). Both use this module, so the
 * assertions are one.
 */
import { spawn } from "node:child_process";
import * as path from "node:path";
import * as fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { COMMANDS } from "../src/cli/registry.ts";
import { FAILURE_CODES } from "../src/cli/command.ts";

const MAIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "cli", "main.ts");

/**
 * A command line for each command that leaves the project as it found it, or changes it only as that state allows (a
 * table that does not exist, a wait of a second). EVERY command is here: a new one fails tests/cli-state-matrix.test.ts
 * until it has a line, so it is run in every state by construction.
 */
export const MATRIX_ARGS: Readonly<Record<string, readonly string[]>> = {
  help: [],
  doctor: [],
  init: [],
  start: [],
  tables: ["no_such_table"],
  // with a sync, so the flag is read in every state too (a bad one is a usage error before any state is met)
  add: ["no_such_table", "--sync", "poll 30s"],
  remove: ["no_such_table"],
  wait: ["--timeout", "1"],
  // the list: reads the database (or asks the run), writes nothing
  publication: [],
  user: ["list"],
  // no URL: refused in every state, with the way out (stdin is closed, so a server would end at once)
  mcp: [],
  // needs a run: below one it answers the state's code, and with no tunnel started
  share: [],
  status: [],
  // never a browser: in a state with no run it is refused before; --no-open whatever happens
  ui: ["--no-open"],
  sync: ["no_such_table"],
  logs: [],
  // a session that is not open: refused by name in every state with a run, and by the state without one
  cancel: ["99999"],
  usage: [],
  // needs a run: below one it answers the state's code; it changes nothing in any state
  upgrade: ["--check"],
  stop: [],
  destroy: [],
  serve: [],
  // the service is matrixEnv's MASON_CLOUD_URL, where nothing listens: refused with the way out, nothing saved
  login: [],
  // nothing saved for that service in the matrix's HOME: said, exit 0, nothing sent
  logout: [],
  // a dry run: the project checked and its files listed, nothing sent and no login needed (the matrix's projects name
  // a database by a literal URL with a password: refused with the way out where one is)
  deploy: ["--replica", "acme/shop", "--dry-run"],
  // the matrix's HOME has no login and its environment no MASON_TOKEN: refused before a byte is sent, in every state
  replica: ["list"],
  token: ["list"],
};

/**
 * MORE LINES of a command whose modes answer from different places (review: `user disable|enable` and `logs --events|
 * --running|--requests` ran only against a fake run): each run in every state too, with --json alone (the person's
 * form of each is its command's line above; a line a state runs is a process, and the matrix is the suite's slowest).
 */
export const MATRIX_MORE: Readonly<Record<string, ReadonlyArray<readonly string[]>>> = {
  // check reads the password from stdin, which the matrix closes: below the project the state's answer, else a wrong line
  user: [["disable", "no_such_user"], ["enable", "no_such_user"], ["from", "no_such_user", "10.0.0.0/8"], ["check", "no_such_user"]],
  logs: [["--events"], ["--running"], ["--requests"]],
  // a generated table named: below a run the state's answer, with one no such table
  wait: [["no_such_table", "--timeout", "1"]],
};

/** Further lines a command is run with in every state, beside MATRIX_ARGS's (a flag of its own that must refuse
 *  before it writes: `--role` names a role the roles file lacks, so no user is ever added). */
export const MATRIX_EXTRA_ARGS: Readonly<Record<string, readonly (readonly string[])[]>> = {
  user: [["add", "nobody", "--role", "no_such_role"], ["add", "nobody", "--role", "no_such_role", "--set", "tenant=1"]],
  // create reads the project's sources file first: the state's answer, a url: written in the file (refused: the
  // replica reads it by a variable), or, where it names one (the demo), not signed in; nothing is ever sent. delete
  // and upgrade need no project: not signed in, in every state (without --yes, and no terminal, a wrong line before that)
  replica: [["status", "acme/shop"], ["create", "acme/shop", "--region", "eu", "--size", "50"], ["delete", "acme/shop", "--yes"], ["upgrade", "acme/shop", "--yes"]],
  token: [["create", "--replica", "acme/shop"], ["revoke", "tok_1", "--org", "acme"]],
};

/**
 * LINES THAT NAME A REPLICA ON A HOSTED SERVICE (`mason user … --replica`): they need no project, so every state answers
 * them alike, and none with the state's code. The matrix's HOME has no login and its environment no MASON_TOKEN, so
 * each is refused before a byte is sent (`refused`, mason login), whatever the folder holds. Without `--replica`, and
 * with MASON_REPLICA unset (matrixEnv), every line above is the local command's, unchanged.
 */
export const MATRIX_HOSTED: Readonly<Record<string, ReadonlyArray<readonly string[]>>> = {
  user: [["list", "--replica", "acme/shop"], ["add", "nobody", "--role", "agent", "--set", "tenant=1", "--replica", "acme/shop"], ["remove", "nobody", "--replica", "acme/shop"]],
};

/** The commands a state may not run in the matrix because they CHANGE it: they are the session's transitions. */
export const TRANSITIONS: ReadonlySet<string> = new Set(["start", "stop"]);

export interface Answer { argv: string[]; code: number | null; signal: string | null; stdout: string; stderr: string; ms: number }

/**
 * The environment a matrix command runs in: the caller's, with every setting that would point it elsewhere taken out —
 * and MASON_DEBUG=1, so an uncaught exception prints its stack and STACK sees it (review of #434: main.ts folds a crash
 * into an ordinary `failed`, which a state that meets the command's need accepted).
 */
export function matrixEnv(extra: Record<string, string> = {}): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (/^(PG|CLICKHOUSE_|MASON_|DATABASE_URL$|FORCE_COLOR$|NO_COLOR$|IT_|XDG_CONFIG_HOME$)/.test(k)) continue;
    env[k] = v;
  }
  // a hosted service's commands (mason login, mason logout) never reach a real one from a test: port 1 answers nothing
  return { ...env, MASON_DEBUG: "1", MASON_CLOUD_URL: "http://127.0.0.1:1", ...extra };
}

/**
 * The environment additions for a `mason` process (and the run it spawns) that reads `bytes` as its container's memory
 * limit: a preload, written in `dir`, that answers cgroup v2's `/sys/fs/cgroup/memory.max` with it, as a container's
 * kernel would (src/duck/store.ts machineMemory reads that file; issue 301's floor is held on it). Nothing in src/ reads a
 * test's variable: the file is the seam, as in a container.
 */
export function containerMemoryEnv(dir: string, bytes: number): Record<string, string> {
  const hook = path.join(dir, "cgroup-memory.mjs");
  fs.writeFileSync(hook, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const read = fs.readFileSync;
fs.readFileSync = function (file, ...rest) { return file === "/sys/fs/cgroup/memory.max" ? ${JSON.stringify(`${bytes}\n`)} : read.call(this, file, ...rest); };
syncBuiltinESMExports();
`);
  return { NODE_OPTIONS: `--import=${pathToFileURL(hook).href}` };
}

/** One `mason` command as a process: its exit, its two streams, how long it took. Killed after `timeoutMs`. */
export function runMason(cwd: string, argv: string[], env: Record<string, string>, timeoutMs = 60_000, main = MAIN, stdin?: string): Promise<Answer> {
  const t0 = Date.now();
  return new Promise((resolve) => {
    // stdin: none (/dev/null), or `stdin` written whole and closed (a pipe: `mason replica create`'s URL)
    const child = spawn(process.execPath, [main, ...argv], { cwd, env, stdio: [stdin === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    if (stdin !== undefined) {
      // a command that refuses before it reads stdin closes it: EPIPE then is the command's choice, said by its answer
      child.stdin!.on("error", (e: NodeJS.ErrnoException) => { if (e.code !== "EPIPE") throw e; });
      child.stdin!.end(stdin);
    }
    let stdout = "", stderr = "";
    child.stdout!.on("data", (b: Buffer) => { stdout += b.toString(); });
    child.stderr!.on("data", (b: Buffer) => { stderr += b.toString(); });
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code, signal) => { clearTimeout(timer); resolve({ argv, code, signal, stdout, stderr, ms: Date.now() - t0 }); });
  });
}

const STACK = /^\s+at .+:\d+:\d+\)?$|^(\w*Error|TypeError|SyntaxError|RangeError)(\s\[\w+\])?: |node:internal\//m;

/**
 * What is wrong with one answer, as sentences (none when it is right). `json`: the command was asked for --json.
 * `codes`: the failure codes this state may answer with (an empty list: any of FAILURE_CODES).
 */
export function answerProblems(cmd: string, a: Answer, json: boolean, codes: readonly string[] = []): string[] {
  const p: string[] = [];
  const line = `mason ${a.argv.join(" ")}`;
  if (a.signal) return [`${line}: killed (${a.signal}) after ${a.ms} ms — it hung`];
  if (a.code === null || ![0, 1, 2, 124].includes(a.code)) p.push(`${line}: exit ${a.code}, not 0, 1, 2 or 124`);
  // mason logs prints the service's log, whose lines may carry a child's error: its own stack would be on stderr
  if ((cmd !== "logs" && STACK.test(a.stdout)) || STACK.test(a.stderr)) p.push(`${line}: printed a stack or an uncaught error:\n${(a.stderr || a.stdout).slice(0, 600)}`);
  if (json) {
    let v: unknown;
    try { v = JSON.parse(a.stdout); }
    catch { p.push(`${line}: stdout is not one JSON object:\n${a.stdout.slice(0, 400)}${a.stderr ? `\n(stderr: ${a.stderr.slice(0, 300)})` : ""}`); return p; }
    if (typeof v !== "object" || v === null || Array.isArray(v)) { p.push(`${line}: stdout is JSON but not an object`); return p; }
    const o = v as Record<string, unknown>;
    if (!Array.isArray(o.next)) p.push(`${line}: no "next" list`);
    else for (const n of o.next as unknown[]) {
      const s = n as Record<string, unknown>;
      if (typeof s?.command !== "string" || typeof s?.what !== "string") { p.push(`${line}: a next step is not { command, what }: ${JSON.stringify(n)}`); break; }
    }
    const spec = COMMANDS.find((c) => c.name === cmd);
    // a failure is { error, next } whatever the command; an answer is what its help declares
    const failure = a.code !== 0 && "error" in o && !VERDICTS.has(cmd);
    // (a command that did part of its work keeps its own keys beside error: mason add's tables, mason wait's state)
    const declared = failure ? [...new Set([...(spec?.json ?? []), "error", "next"])] : spec?.json ?? [];
    for (const k of Object.keys(o)) if (!declared.includes(k)) p.push(`${line}: key ${k} is not one its ${failure ? "failure" : "help"} declares (${declared.join(", ")})`);
    if (a.code !== 0 && !VERDICTS.has(cmd)) {
      const e = o.error as Record<string, unknown> | undefined;
      // a crash is never an answer, whatever its code: main.ts's catch-all says it is a bug
      if (typeof e?.fix === "string" && /a bug in mason/.test(e.fix)) p.push(`${line}: crashed (main.ts's catch-all): ${String(e.message)}`);
      if (!e || typeof e.message !== "string" || typeof e.code !== "string") p.push(`${line}: exit ${a.code} without { error: { code, message } }:\n${a.stdout.slice(0, 400)}`);
      else if (!Object.hasOwn(FAILURE_CODES, e.code) && cmd !== "query") p.push(`${line}: error code ${e.code} is not one of FAILURE_CODES`);
      else if (codes.length && !codes.includes(e.code)) p.push(`${line}: error code ${e.code}, where this state answers ${codes.join(" or ")}: ${e.message}`);
    }
  } else if (a.code !== 0 && !VERDICTS.has(cmd)) {
    // the failure's head is a line of its own; progress drawn on stderr before it is a command's right (mason wait's bars,
    // found in CI: a wait that timed out during the loop's own apply)
    // the failure shape (src/cli/command.ts failureText): the checklist's mark, then `mason <cmd>: <what is wrong>`
    if (!a.stderr.split("\n").some((l) => l.startsWith(`✗ mason ${cmd}: `))) {
      p.push(`${line}: exit ${a.code}, and stderr has no "mason ${cmd}: …" line (the failure shape):\n${(a.stderr || a.stdout || "(nothing at all)").slice(0, 600)}`);
    }
    if (codes.length) {
      // the human form carries no code: the state's words are checked by the JSON form beside it
    }
  }
  return p;
}

/**
 * The commands whose answer IS a verdict, exit 1 meaning "no" (mason doctor: not ready, with every check and the way out,
 * in its own declared shape), as `test` answers. Every other exit 1 is a failure, in the failure shape.
 */
export const VERDICTS: ReadonlySet<string> = new Set(["doctor"]);

/** The commands that take --json (every one but help and types). */
export const takesJson = (cmd: string): boolean => Object.hasOwn(COMMANDS.find((c) => c.name === cmd)?.options ?? {}, "json");
