/**
 * THE PAGE'S LOOK (issue 1237; src/web/look.js, app.css "the looks"): the sidebar's Theme control offers System and each
 * look of `LOOKS` (Light, Dark, Colourful). System follows the computer's setting; a look chosen holds whatever it says,
 * kept in this browser across reloads; a browser that keeps no storage still takes the choice for the page while it is
 * open. It holds:
 *
 * - ONE SET OF TOKENS PER LOOK, which cannot drift: every look of the list is one rule of app.css and every rule a look
 *   of the list. Light's rule is under every look. A look without a base sets every token Light writes with a colour of
 *   its own, and only Light's tokens. A look on Light's base sets only Light's tokens. No rule outside a look writes a
 *   colour of its own (a literal is the one place a look forgets).
 * - EACH PAGE ITS OWN COLOUR in Colourful: every page of PAGES has its `--page-<id>` and its `[data-page]` rule; each
 *   colour meets 4.5:1 as text on every surface the page writes it on, and under white words as the primary action.
 * - THE CHOICE, over a fake window and document (look.js is a classic script, run here as index.html runs it), and in a
 *   real browser where Playwright is installed (CI installs it, and there the browser tests refuse to skip): applied and
 *   kept across a reload, System following the computer as it changes, storage blocked, and never a flash of another
 *   look while the page loads.
 */
import { test, after } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";
import { createRequire } from "node:module";
import { WEB, NOW, serveThePage } from "./web-lists-fixtures.ts";

// read whole, or empty where there is none (each test then fails by name, never the file at its load)
const LOOK_JS = fs.existsSync(path.join(WEB, "look.js")) ? fs.readFileSync(path.join(WEB, "look.js"), "utf8") : "";
const CSS = fs.readFileSync(path.join(WEB, "app.css"), "utf8");
const HTML = fs.readFileSync(path.join(WEB, "index.html"), "utf8");

// ------------------------------------------------------------------ look.js over a fake window and document

type Look = { id: string; label: string; system?: string; base?: string };
type Run = {
  look(): string | undefined; select: { innerHTML: string; value: string; change(v: string): void };
  api: { LOOKS: Look[]; choice(): string; look(): string; choose(id: string): void; onChange(f: (l: string) => void): void };
  store: Map<string, string>; setDark(d: boolean): void; storageEvent(key: string, value: string | null): void; said: string[];
};

/** Runs look.js as index.html does, over a fake window and document. `storage`: kept ("ok"), none at all ("blocked":
 *  reading `localStorage` throws, as a browser that blocks it does), or one that refuses a write ("full"). */
function runLook({ store = new Map<string, string>(), dark = false, storage = "ok" as "ok" | "blocked" | "full" } = {}): Run {
  const media = { matches: dark, listeners: [] as Array<() => void>, addEventListener(_t: string, f: () => void) { this.listeners.push(f); } };
  const select = { innerHTML: "", value: "", listeners: [] as Array<() => void>, addEventListener(_t: string, f: () => void) { this.listeners.push(f); },
    change(v: string) { this.value = v; for (const f of this.listeners) f(); } };
  const root = { dataset: {} as Record<string, string> };
  const doc = { readyState: "complete", documentElement: root, getElementById: (id: string) => id === "look" ? select : null, addEventListener() { /* parsed already */ } };
  const said: string[] = [];
  const winListeners: Record<string, Array<(e: unknown) => void>> = {};
  const win: Record<string, unknown> = {
    matchMedia: (q: string) => { assert.equal(q, "(prefers-color-scheme: dark)"); return media; },
    console: { info: (m: string) => said.push(m) },
    addEventListener: (t: string, f: (e: unknown) => void) => { (winListeners[t] ??= []).push(f); },
  };
  Object.defineProperty(win, "localStorage", {
    get() {
      if (storage === "blocked") throw Object.assign(new Error("The operation is insecure."), { name: "SecurityError" });
      return { getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => { if (storage === "full") throw Object.assign(new Error("quota"), { name: "QuotaExceededError" }); store.set(k, v); } };
    },
  });
  vm.runInNewContext(LOOK_JS, { window: win, document: doc });
  return {
    look: () => root.dataset.look, select, api: win.MasonLook as Run["api"], store, said,
    setDark(d) { media.matches = d; for (const f of media.listeners) f(); },
    storageEvent(key, value) { for (const f of winListeners.storage ?? []) f({ key, newValue: value }); },
  };
}

/** The looks, as plain data (they were made in another realm). */
const LOOKS: Look[] = JSON.parse(JSON.stringify(runLook().api?.LOOKS ?? []));

test("the looks are System, Light, Dark and Colourful, each written into the Theme control in that order, System the default", () => {
  assert.deepEqual(LOOKS.map((l) => [l.id, l.label]), [["light", "Light"], ["dark", "Dark"], ["colourful", "Colourful"]]);
  const r = runLook();
  assert.equal(r.select.innerHTML, `<option value="system">System</option><option value="light">Light</option><option value="dark">Dark</option><option value="colourful">Colourful</option>`);
  assert.equal(r.select.value, "system", "nothing chosen: System");
  assert.equal(r.api.choice(), "system");
  assert.match(HTML, /<label for="look"><span id="look-icon"><\/span><span class="label">Theme<\/span><\/label><select id="look"><\/select>/,
    "the control has its label, which a screen reader reads, and is a select: Tab reaches it, the arrows choose");
  // the classic script in the <head>, before the stylesheets and the body: the look is set before the page is drawn
  const head = HTML.slice(0, HTML.indexOf("</head>"));
  assert.ok(head.includes(`<script src="look.js"></script>`) && head.indexOf(`<script src="look.js">`) < head.indexOf(`<link rel="stylesheet"`),
    "look.js runs in the head, before the stylesheets, never deferred nor a module");
});

test("System follows the computer's setting, at load and as it changes; Light and Dark hold whatever it says", () => {
  const changes: string[] = [];
  const r = runLook({ dark: false });
  r.api.onChange((l) => changes.push(l));
  assert.equal(r.look(), "light");
  r.setDark(true);
  assert.equal(r.look(), "dark", "the computer turned dark: System follows");
  r.setDark(false);
  assert.equal(r.look(), "light");
  assert.deepEqual(changes, ["dark", "light"], "each change is said, so the charts are drawn again (src/web/app.js)");
  assert.equal(runLook({ dark: true }).look(), "dark", "a page opened on a dark computer is dark from the start");
  r.select.change("light");
  r.setDark(true);
  assert.equal(r.look(), "light", "Light chosen: the computer's dark changes nothing");
  r.select.change("dark");
  r.setDark(false);
  assert.equal(r.look(), "dark", "Dark chosen: the computer's light changes nothing");
  assert.equal(r.store.get("mason-look"), "dark");
});

test("a look chosen is applied at once and kept in this browser: the next page load opens in it, its control saying it", () => {
  for (const id of ["dark", "colourful", "light", "system"]) {
    const store = new Map<string, string>();
    const first = runLook({ store, dark: false });
    first.select.change(id);
    assert.equal(first.api.choice(), id);
    assert.equal(first.look(), id === "system" ? "light" : id, `${id}: applied at once`);
    assert.deepEqual([...store], [["mason-look", id]], `${id}: kept under the page's one key, and nothing else is`);
    const reloaded = runLook({ store, dark: true });
    assert.equal(reloaded.look(), id === "system" ? "dark" : id, `${id}: kept across a reload`);
    assert.equal(reloaded.select.value, id, `${id}: the control says it after a reload`);
  }
  // a choice made in another tab of the page is followed; a value this page does not know is System's
  const r = runLook();
  r.storageEvent("mason-look", "colourful");
  assert.equal(r.look(), "colourful");
  assert.equal(r.select.value, "colourful");
  r.storageEvent("other", "dark");
  assert.equal(r.look(), "colourful", "another key changes nothing");
  assert.equal(runLook({ store: new Map([["mason-look", "neon"]]) }).look(), "light", "a look since removed: System's");
  assert.equal(runLook({ store: new Map([["mason-look", "neon"]]) }).select.value, "system");
  r.api.choose("neon");
  assert.equal(r.look(), "colourful", "a look the page does not know is never applied");
});

test("a browser that keeps no storage still takes the choice for the page while it is open, and says why once in the console", () => {
  for (const storage of ["blocked", "full"] as const) {
    const r = runLook({ storage, dark: false });
    assert.equal(r.look(), "light", `${storage}: System at the start`);
    r.select.change("dark");
    assert.equal(r.look(), "dark", `${storage}: the choice applied all the same`);
    r.select.change("colourful");
    assert.equal(r.look(), "colourful");
    assert.equal(r.said.length, 1, `${storage}: said once: ${JSON.stringify(r.said)}`);
    assert.match(r.said[0]!, /only while this page is open/);
  }
});

// ------------------------------------------------------------------ app.css: one rule of tokens per look

const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "");
const COLOUR = /#[0-9a-fA-F]{3,8}(?![\w-])|\b(?:rgb|hsl)a?\(/;
/** Each look's rule, by its id: its selector and its tokens (name → value). */
function lookRules(css: string) {
  const rules = new Map<string, { selector: string; tokens: Map<string, string> }>();
  for (const m of stripComments(css).matchAll(/(?:^|\n)(:root, \[data-page\]|:root\[data-look="(\w+)"\], :root\[data-look="\2"\] \[data-page\]) \{([^}]*)\}/g)) {
    const id = m[2] ?? "light";
    assert.ok(!rules.has(id), `the look ${id} is one rule`);
    rules.set(id, { selector: m[1]!, tokens: new Map([...m[3]!.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((t) => [t[1]!, t[2]!.trim()])) });
  }
  return rules;
}

test("one set of tokens per look, which cannot drift: the list and the rules are equal, and each look sets what it must", () => {
  const rules = lookRules(CSS);
  assert.deepEqual([...rules.keys()].sort(), LOOKS.map((l) => l.id).sort(), "every look of the list is a rule of app.css, and every rule a look");
  const light = rules.get("light")!.tokens;
  const own = [...light].filter(([, v]) => COLOUR.test(v)).map(([k]) => k);
  assert.ok(own.length > 40 && own.includes("--bg") && own.includes("--chart-mark"), "Light writes the page's colours");
  for (const look of LOOKS.filter((l) => l.id !== "light")) {
    const tokens = [...rules.get(look.id)!.tokens.keys()];
    assert.deepEqual(tokens.filter((k) => !light.has(k)), [], `${look.id} sets only Light's tokens`);
    if (look.base === undefined) assert.deepEqual(own.filter((k) => !tokens.includes(k)), [], `${look.id} has no base: it sets every colour Light writes`);
    else assert.equal(look.base, "light", `${look.id}: only Light can be a base (its rule is under every look)`);
    assert.equal(look.base === undefined, look.system !== undefined, `${look.id}: a look System shows is a whole look`);
  }
  // no rule outside a look writes a colour of its own, so no look can be forgotten by one
  let rest = stripComments(CSS);
  for (const { selector } of rules.values()) rest = rest.replace(new RegExp(`(^|\\n)${selector.replace(/[[\]().*+?^$|\\]/g, "\\$&")} \\{[^}]*\\}`), "");
  for (const block of rest.matchAll(/\{([^{}]*)\}/g)) {
    if (/^\s*font-family:[^;]*;\s*src: url\(/.test(block[1]!)) continue;
    assert.doesNotMatch(block[1]!, COLOUR, `a rule outside the looks writes a colour of its own: {${block[1]!.trim().slice(0, 120)}}`);
  }
});

test("each page has its own colour in a look that gives one: a token per page, its part and its sidebar item marked", async () => {
  const { PAGES } = await import(path.join(WEB, "app.js") as string) as { PAGES: Array<{ id: string }> };
  const light = lookRules(CSS).get("light")!.tokens;
  const css = stripComments(CSS);
  for (const { id } of PAGES) {
    assert.equal(light.get(`--page-${id}`), "var(--accent)", `${id}: Light gives it the accent`);
    assert.match(css, new RegExp(`\\n\\[data-page="${id}"\\] \\{ --page: var\\(--page-${id}\\); \\}`), `${id}: its part takes its colour`);
    assert.match(HTML, new RegExp(`<section id="page-${id}"[^>]* data-page="${id}">`), `${id}: its section carries its id`);
  }
  assert.match(css, /\n:root \{ --page: var\(--page-frame\); \}/, "outside a page, the frame's colour");
});

// the WCAG 2 contrast of two #rrggbb colours, and a colour mixed `p` of `a` into `b` in sRGB (as CSS's color-mix does)
const channels = (h: string) => h.slice(1).match(/../g)!.map((x) => parseInt(x, 16));
const luminance = (h: string) => { const [r, g, b] = channels(h).map((v) => v / 255).map((v) => v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
const contrast = (a: string, b: string) => { const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p); return (x! + 0.05) / (y! + 0.05); };
const mix = (a: string, p: number, b: string) => "#" + channels(a).map((v, i) => Math.round(v * p + channels(b)[i]! * (1 - p)).toString(16).padStart(2, "0")).join("");

test("Colourful is as readable as Light: every page colour meets 4.5:1 as words on each surface, and white words on it meet 4.5:1", () => {
  const rules = lookRules(CSS);
  const light = rules.get("light")!.tokens, colourful = rules.get("colourful")!.tokens;
  const hex = (k: string) => { const v = colourful.get(k) ?? light.get(k)!; assert.match(v, /^#[0-9a-f]{6}$/, `${k} is a colour of its own (${v})`); return v; };
  assert.equal(colourful.get("--current"), "color-mix(in srgb, var(--page) 14%, var(--side))", "the current row: the page's colour, a little, on the sidebar");
  assert.equal(colourful.get("--cta"), "var(--page)", "the primary action in the page's colour");
  const surfaces = ["--bg", "--surface", "--side", "--hover", "--sunken", "--thead-bg", "--zebra"];
  const pages = [...colourful.keys()].filter((k) => k.startsWith("--page-"));
  assert.equal(pages.length, 8);
  // words (a page's title, the primary action's words, the current row's words) at 4.5:1; a mark that is no word (the
  // current item's icon and edge, a focus ring) at 3:1, WCAG's bar for a control's parts
  const words: Array<[string, number]> = [], marks: Array<[string, number]> = [];
  for (const k of pages) {
    const c = hex(k), row = mix(c, 0.14, hex("--side"));
    for (const s of surfaces) words.push([`${k} on ${s}`, contrast(c, hex(s))]);
    words.push([`--fg on ${k}'s current row`, contrast(hex("--fg"), row)]);
    words.push([`--cta-fg on ${k}`, contrast(hex("--cta-fg"), c)]);
    marks.push([`${k}'s icon on its current row`, contrast(c, row)]);
  }
  for (const [list, bar] of [[words, 4.5], [marks, 3]] as const) {
    list.sort((a, b) => a[1] - b[1]);
    assert.ok(list[0]![1] >= bar, `every pair meets ${bar}:1: the lowest ${list[0]![0]} ${list[0]![1].toFixed(2)}`);
  }
  // the states keep their meaning: none of the page colours is the green, amber or rose of a state
  for (const k of pages) for (const s of ["--ok", "--warn", "--bad"]) assert.notEqual(hex(k), hex(s), `${k} is not ${s}`);
  // the charts: four colours of their own, each a mark that stands out on a chart's surface (3:1)
  const hues = [1, 2, 3, 4].map((i) => hex(`--chart-${i}`));
  assert.equal(new Set(hues).size, 4, "four distinct colours");
  for (const h of hues) assert.ok(contrast(h, hex("--surface")) >= 3, `${h} stands out on a chart's surface`);
});

test("a series chart is drawn in its spec's colour, the mark's in a look with one accent; Usage's four charts each their own", async () => {
  const charts = await import(path.join(WEB, "charts.js") as string) as { chartOptions(s: unknown, t: unknown, w: number, h: number, u?: unknown): any; CHART_HUES: number };
  const { usageSpecs } = await import(path.join(WEB, "pages", "usage.js") as string) as { usageSpecs(u: unknown): Record<string, { hue?: number }> };
  assert.equal(charts.CHART_HUES, 4);
  const theme = { trend: "#aaa", mark: "#07f", grid: "#eee", text: "#888", font: "mono", hues: ["#111111", "#222222", "#333333", "#444444"] };
  const line = (hue?: number) => charts.chartOptions({ kind: "line", label: "x", x: [1, 2], y: [1, 2], ...(hue ? { hue } : {}) }, theme, 400, 160);
  assert.equal(line(3).series[1].stroke, "#333333");
  assert.equal(line(3).cursor.points.fill, "#333333", "the hovered point in the chart's colour");
  assert.equal(line().series[1].stroke, "#111111", "no hue: the first");
  assert.equal(charts.chartOptions({ kind: "line", label: "x", x: [1, 2], y: [1, 2], hue: 2 }, { ...theme, hues: undefined }, 400, 160).series[1].stroke, "#07f", "no hues read: the mark's");
  const spark = charts.chartOptions({ kind: "spark", label: "x", x: [1, 2], y: [1, 2], hue: 2 }, theme, 200, 48);
  assert.equal(spark.series[1].points.fill, "#07f", "a sparkline's dot is the mark's: its page's colour");
  const samples = [0, 1].map((i) => ({ at: new Date(NOW + i * 3_600_000).toISOString(), statements: 1, durationP95Ms: 2, copyBytes: 3, copyRows: 4, statementsRefused: 0, statementsFailed: 0, rowsSent: 1, bytesSent: 1 }));
  const specs = usageSpecs({ samples, stepSeconds: 3600 });
  assert.deepEqual(["usage-statements", "usage-p95", "usage-copy-bytes", "usage-copy-rows"].map((k) => specs[k]?.hue), [1, 2, 3, 4]);
});

// ------------------------------------------------------------------ in a real browser

type Page = { goto(url: string): Promise<unknown>; reload(): Promise<unknown>; waitForSelector(s: string): Promise<unknown>; evaluate<T = unknown>(expression: string): Promise<T>;
  selectOption(selector: string, value: string): Promise<unknown>; emulateMedia(o: { colorScheme: "light" | "dark" }): Promise<void>; addInitScript(script: string): Promise<void>;
  on(event: "pageerror", f: (e: Error) => void): void; close(): Promise<void> };
type Context = { newPage(): Promise<Page>; close(): Promise<void> };
type Browser = { newContext(o: { viewport: { width: number; height: number }; colorScheme: "light" | "dark" }): Promise<Context>; close(): Promise<void> };
const playwright = ((): { chromium: { launch(): Promise<Browser> } } | null => {
  try { return createRequire(import.meta.url)("playwright"); } catch { return null; }
})();
// in CI a browser test that skips guards nothing: there it fails instead (GitHub Actions sets CI=true)
const noBrowser = playwright === null && process.env.CI !== "true" ? "Playwright is not installed here (require('playwright')): the look needs a browser" : false;
const served = noBrowser ? null : serveThePage();
let browser: Browser | null = null;
after(async () => {
  await browser?.close();
  await (await served)?.close();
});

/** A new browser profile (its own storage) on the computer's `scheme`, the page open at the Overview. */
async function open(scheme: "light" | "dark", init?: string): Promise<{ page: Page; context: Context; errors: Error[] }> {
  assert.ok(playwright !== null, "CI runs this test: Playwright and its Chromium are installed there (.github/workflows/ci.yml)");
  browser ??= await playwright.chromium.launch();
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: scheme });
  const page = await context.newPage();
  const errors: Error[] = [];
  page.on("pageerror", (e) => errors.push(e));
  if (init !== undefined) await page.addInitScript(init);
  await page.goto(`http://127.0.0.1:${(await served)!.port}/#overview`);
  await page.waitForSelector("#page-status table.tables");
  return { page, context, errors };
}
const shown = (page: Page) => page.evaluate<{ look: string; choice: string; bg: string; heading: string; tablesIcon: string }>(`(() => ({
  look: document.documentElement.dataset.look, choice: document.getElementById("look").value,
  bg: getComputedStyle(document.body).backgroundColor,
  heading: getComputedStyle(document.querySelector("#status-h")).color,
  tablesIcon: getComputedStyle(document.querySelector('.nav [data-page="tables"] .icon')).color,
}))()`);
const rgb = (h: string) => `rgb(${channels(h).join(", ")})`;

test("in the browser: each look chosen is applied at once and kept across a reload; the charts' and pages' colours follow", { skip: noBrowser }, async () => {
  const { page, context, errors } = await open("light");
  assert.deepEqual(await shown(page), { look: "light", choice: "system", bg: rgb("#f6f5f2"), heading: rgb("#2d2a27"), tablesIcon: rgb("#615c56") }, "System on a light computer");
  await page.selectOption("#look", "dark");
  assert.deepEqual(await shown(page), { look: "dark", choice: "dark", bg: rgb("#16181c"), heading: rgb("#e7e5e1"), tablesIcon: rgb("#aaa69f") }, "Dark, at once");
  await page.reload();
  await page.waitForSelector("#page-status table.tables");
  assert.equal((await shown(page)).look, "dark", "Dark, after a reload");
  assert.equal((await shown(page)).choice, "dark");
  await page.selectOption("#look", "colourful");
  const c = await shown(page);
  assert.deepEqual(c, { look: "colourful", choice: "colourful", bg: rgb("#f6f5f2"), heading: rgb("#1d4ed8"), tablesIcon: rgb("#a21caf") },
    "Colourful: Light's stone, the Overview's title in its colour, the Tables item in its own");
  await page.reload();
  await page.waitForSelector("#page-status table.tables");
  assert.deepEqual(await shown(page), c, "Colourful, after a reload");
  // each page its own colour: the Tables page's title is its own
  await page.goto(`http://127.0.0.1:${(await served)!.port}/#tables`);
  await page.waitForSelector("#page-tables table.catalog");
  assert.equal(await page.evaluate<string>(`getComputedStyle(document.querySelector("#tables-h")).color`), rgb("#a21caf"));
  // the current item: a little of the page's colour on the sidebar's stone (said by the browser as `color(srgb r g b)`)
  const row = (await page.evaluate<string>(`getComputedStyle(document.querySelector('.nav [data-page="tables"] a')).backgroundColor`)).match(/^color\(srgb ([\d.]+) ([\d.]+) ([\d.]+)\)$/);
  assert.ok(row !== null, "the current item's background is a mix of colours");
  assert.deepEqual(row.slice(1).map((v) => Math.round(Number(v) * 255)), channels(mix("#a21caf", 0.14, "#f2f0ec")));
  // the Usage page's charts, each in its own colour
  await page.goto(`http://127.0.0.1:${(await served)!.port}/#observability/usage?range=24h`);
  await page.waitForSelector("#page-usage .chart.series.drawn canvas");
  // what src/web/charts.js reads from a chart's holder (`themeOf`): the four colours, and the Usage page's own mark
  const read = await page.evaluate<string[]>(`(() => { const cs = getComputedStyle(document.querySelector("#page-usage .chart.series"));
    return ["--chart-1", "--chart-2", "--chart-3", "--chart-4", "--chart-mark"].map((k) => cs.getPropertyValue(k).trim()); })()`);
  assert.deepEqual(read, ["#2563eb", "#c026d3", "#0891b2", "#5b21b6", "#0e7490"]);
  // another look chosen: every chart is drawn again in its colours (src/web/app.js: MasonLook.onChange → retheme)
  await page.evaluate(`window.__drawn = [...document.querySelectorAll("#page-usage .chart canvas")]`);
  await page.selectOption("#look", "dark");
  await page.waitForSelector("#page-usage .chart.series.drawn canvas");
  assert.equal(await page.evaluate<boolean>(`(() => { const now = [...document.querySelectorAll("#page-usage .chart canvas")];
    return now.length === window.__drawn.length && now.length > 0 && now.every((c) => !window.__drawn.includes(c)); })()`), true, "every chart drawn again");
  assert.deepEqual(errors, []);
  await context.close();
});

test("in the browser: System follows the computer's setting as it changes, and a look chosen holds whatever it says", { skip: noBrowser }, async () => {
  const { page, context } = await open("dark");
  assert.equal((await shown(page)).look, "dark", "System on a dark computer");
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForSelector(`html[data-look="light"]`);
  assert.equal((await shown(page)).bg, rgb("#f6f5f2"));
  await page.selectOption("#look", "dark");
  await page.emulateMedia({ colorScheme: "light" });
  assert.equal((await shown(page)).look, "dark");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.selectOption("#look", "light");
  assert.equal((await shown(page)).look, "light", "Light on a dark computer");
  await context.close();
});

test("in the browser: with storage blocked the control still works for the page as it is open, and nothing breaks", { skip: noBrowser }, async () => {
  const block = `Object.defineProperty(window, "localStorage", { get() { throw new DOMException("The operation is insecure.", "SecurityError"); } });`;
  const { page, context, errors } = await open("light", block);
  assert.equal((await shown(page)).look, "light");
  await page.selectOption("#look", "colourful");
  assert.equal((await shown(page)).heading, rgb("#1d4ed8"));
  await page.reload();
  await page.waitForSelector("#page-status table.tables");
  assert.equal((await shown(page)).look, "light", "nothing kept: System again after a reload");
  assert.deepEqual(errors, [], "no error on the page");
  await context.close();
});

test("in the browser: the page never shows another look while it loads — the chosen one is set before the body is parsed", { skip: noBrowser }, async () => {
  // the look on <html> when the <body> first appears, before anything of it is drawn
  const watch = `new MutationObserver((_, o) => { if (document.body) { window.__lookAtBody = document.documentElement.dataset.look ?? "none"; o.disconnect(); } }).observe(document, { childList: true, subtree: true });`;
  const { page, context } = await open("light", watch);
  assert.equal(await page.evaluate<string>("window.__lookAtBody"), "light");
  await page.selectOption("#look", "dark");
  await page.reload();
  await page.waitForSelector("#page-status table.tables");
  assert.equal(await page.evaluate<string>("window.__lookAtBody"), "dark", "Dark from the first moment, on a light computer");
  await context.close();
});
