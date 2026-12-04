/**
 * THE PAGE'S LOOK (issue 1237; docs/WEB-UI.md "Presentation"): the sidebar's Theme control offers System and each look
 * of `LOOKS`. System, the default, shows the look the computer's light or dark setting names, and follows it when it
 * changes. A look chosen holds whatever the computer says.
 *
 * A LOOK IS ITS ENTRY HERE AND ONE RULE OF COLOUR TOKENS IN app.css, nothing else: `<html data-look="<id>">` chooses the
 * rule `:root[data-look="<id>"]` (Light's rule, `:root`, is under every look). The control's options are written from
 * this list. tests/web-look.test.ts holds the list and the rules equal, and every look to the tokens it must set.
 *
 * A CLASSIC SCRIPT, NOT A MODULE: index.html loads it in its <head>, before the stylesheets and the body, so the look is
 * set before the page is first drawn and never flashes another while it loads (a module runs only after the page is
 * parsed). It shares nothing with the modules but `window.MasonLook`, which app.js reads to redraw the charts when the
 * look changes (`onChange`).
 *
 * THE CHOICE IS A PERSON'S, KEPT IN THIS BROWSER ONLY (`localStorage`, under `KEY`): never sent to the run, never in the
 * project. Storage holds the look's id and nothing else; the run's token is never in it (the cookie carries that). Where
 * the browser keeps no storage (a private window, storage blocked), the choice holds for the page while it is open.
 */
(() => {
  /**
   * The looks the control offers after System, in its order. `system`: the computer's setting System shows this look
   * for. `base`: the look whose tokens this one starts from, so its rule sets only what differs (only Light can be a
   * base: its rule is under every look). A look without one sets every colour of its own.
   */
  const LOOKS = Object.freeze([
    Object.freeze({ id: "light", label: "Light", system: "light" }),
    Object.freeze({ id: "dark", label: "Dark", system: "dark" }),
    Object.freeze({ id: "colourful", label: "Colourful", base: "light" }),
  ]);
  /** The choice that follows the computer's setting. */
  const SYSTEM = "system";
  /** Where the choice is kept in this browser. */
  const KEY = "mason-look";

  const win = window, doc = document;
  const known = (id) => id === SYSTEM || LOOKS.some((l) => l.id === id);
  const darkQuery = typeof win.matchMedia === "function" ? win.matchMedia("(prefers-color-scheme: dark)") : null;

  // the storage, or null where the browser keeps none: reading `localStorage` itself throws where storage is blocked
  let storage = null;
  try {
    storage = win.localStorage ?? null;
  } catch (e) {
    // tolerated: the look still works for the page while it is open, as the issue asks; said once, in the console
    win.console?.info?.(`The theme you choose is kept only while this page is open. This browser does not let the page keep it (${e?.name ?? e}).`);
  }
  const read = () => {
    try { return storage?.getItem(KEY) ?? null; } catch (e) {
      // tolerated as above: a browser can refuse a read of storage it has
      win.console?.info?.(`The theme you chose before could not be read (${e?.name ?? e}). The page follows the computer's setting.`);
      return null;
    }
  };
  let refused = false;
  const write = (id) => {
    try { storage?.setItem(KEY, id); } catch (e) {
      // tolerated: the look is applied all the same, for the page while it is open; said once, not at every choice
      if (!refused) win.console?.info?.(`The theme you chose is kept only while this page is open (${e?.name ?? e}).`);
      refused = true;
    }
  };

  const stored = read();
  // an id this page no longer knows (a look since removed) is System's
  let choice = stored !== null && known(stored) ? stored : SYSTEM;
  const listeners = [];

  /** The look shown for a choice: System's is the look for the computer's setting now. */
  const lookOf = (c) => c !== SYSTEM ? c : LOOKS.find((l) => l.system === (darkQuery?.matches === true ? "dark" : "light"))?.id ?? LOOKS[0].id;

  function apply() {
    const look = lookOf(choice);
    if (doc.documentElement.dataset.look === look) return;
    doc.documentElement.dataset.look = look;
    for (const f of listeners) f(look);
  }

  /** The control (index.html's `#look`): its options written from LOOKS, its value the choice. */
  function wire() {
    const select = doc.getElementById("look");
    if (select === null) return;
    select.innerHTML = [{ id: SYSTEM, label: "System" }, ...LOOKS].map((l) => `<option value="${l.id}">${l.label}</option>`).join("");
    select.value = choice;
    select.addEventListener("change", () => choose(select.value));
  }

  /** Choose a look (or System): applied at once, and kept in this browser. */
  function choose(id) {
    if (!known(id)) return;
    choice = id;
    write(id);
    apply();
  }

  apply();
  // System follows the computer as it changes; a choice made in another tab of this page is followed too
  darkQuery?.addEventListener?.("change", () => { if (choice === SYSTEM) apply(); });
  win.addEventListener?.("storage", (e) => {
    if (e.key !== KEY) return;
    choice = e.newValue !== null && known(e.newValue) ? e.newValue : SYSTEM;
    const select = doc.getElementById("look");
    if (select !== null) select.value = choice;
    apply();
  });
  if (doc.readyState === "loading") doc.addEventListener("DOMContentLoaded", wire); else wire();

  win.MasonLook = Object.freeze({
    LOOKS, SYSTEM, KEY, choose,
    /** What is chosen: System or a look's id. */
    choice: () => choice,
    /** The look shown now. */
    look: () => lookOf(choice),
    /** Call `f(look)` whenever the look shown changes (a choice, or the computer's setting under System). */
    onChange: (f) => { listeners.push(f); },
  });
})();
