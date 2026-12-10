import { expect, it } from "vitest";
import type { MineRow, PageData, PageRow } from "./offers.js";
import { page } from "./page.js";

/** An element's place on the page. */
interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
}

/** An element as much as the page's script uses of one. */
class Element {
  children: Element[] = [];
  className = "";
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attributes: Record<string, string> = {};
  hidden = false;
  value = "";
  focused = false;
  parentNode: Element | null = null;
  title = "";
  tabIndex = -1;
  type = "";
  #text = "";
  #listeners: Record<string, ((event?: unknown) => void)[]> = {};
  classList = {
    add: (name: string) => {
      this.className = `${this.className} ${name}`.trim();
    },
    remove: (name: string) => {
      this.className = this.className
        .split(" ")
        .filter((one) => one !== name)
        .join(" ");
    },
  };

  /** Where it is on the page, as the page measures it. */
  box: () => Box = () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0 });

  constructor(public tag: string) {}

  getBoundingClientRect(): Box {
    return this.box();
  }

  get textContent(): string {
    return this.#text + this.children.map((one) => one.textContent).join("");
  }

  set textContent(value: string) {
    this.#text = value;
    this.children = [];
  }

  appendChild(child: Element): Element {
    this.children.push(child);
    return child;
  }

  replaceChildren(): void {
    this.children = [];
  }

  setAttribute(name: string, value: string): void {
    this.attributes[name] = value;
  }

  addEventListener(kind: string, fn: (event?: unknown) => void): void {
    (this.#listeners[kind] ??= []).push(fn);
  }

  click(): void {
    for (const fn of this.#listeners.click ?? []) fn();
  }

  focus(): void {
    this.focused = true;
  }

  /** Moves the pointer onto it. */
  hover(): void {
    for (const fn of this.#listeners.mouseenter ?? []) fn();
  }

  contains(other: unknown): boolean {
    return other === this || this.all().includes(other as Element);
  }

  /** Types into it, as a field. */
  type_(text: string): void {
    this.value = text;
    for (const fn of this.#listeners.input ?? []) fn();
  }

  /** Presses a key on it, and says whether the page kept the key's own
      doing from happening. */
  press(key: string): boolean {
    let kept = false;
    const event = { key, preventDefault: () => (kept = true) };
    for (const fn of this.#listeners.keydown ?? []) fn(event);
    return kept;
  }

  scrollIntoView(): void {}

  querySelectorAll(selector: string): Element[] {
    const name = selector.replace(/^\./, "");
    return this.all().filter((one) => one.className.split(" ").includes(name));
  }

  all(): Element[] {
    return this.children.flatMap((one) => [one, ...one.all()]);
  }
}

/** Runs the page's script against a stand-in document and bridge. */
function load() {
  const html = page();
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
  const byId = new Map<string, Element>();
  for (const id of [
    "rows",
    "count",
    "updated",
    "trouble",
    "trouble-text",
    "refresh",
    "again",
    "asks",
    "mine",
    "mine-count",
    "mine-rows",
    "chips",
    "add",
    "menu",
    "find",
    "options",
    "top",
  ]) {
    byId.set(id, new Element("div"));
  }
  const pick = new Element("span");
  const add = byId.get("add") as Element;
  const menu = byId.get("menu") as Element;
  pick.children = [add, menu];
  add.parentNode = pick;
  menu.hidden = true;
  const away: ((event: { target: unknown }) => void)[] = [];
  const root = { dataset: {} as Record<string, string>, clientWidth: 0 };
  const document = {
    documentElement: root,
    getElementById: (id: string) => byId.get(id) ?? null,
    createElement: (tag: string) => new Element(tag),
    createElementNS: (_: string, tag: string) => new Element(tag),
    addEventListener: (
      kind: string,
      fn: (event: { target: unknown }) => void,
    ) => {
      if (kind === "mousedown") away.push(fn);
    },
    createTextNode: (text: string) => {
      const node = new Element("#text");
      node.textContent = text;
      return node;
    },
  };
  const sent: unknown[] = [];
  const shown: string[] = [];
  const hooks: {
    data?: (data: unknown) => void;
    context?: (context: unknown) => void;
    target?: (target: string) => void;
  } = {};
  const bridge = {
    send: (payload: unknown) => sent.push(payload),
    show: (session: string) => shown.push(session),
    onData: (fn: (data: unknown) => void) => (hooks.data = fn),
    onContext: (fn: (context: unknown) => void) => (hooks.context = fn),
    onTarget: (fn: (target: string) => void) => (hooks.target = fn),
  };
  new Function("window", "document", "setInterval", "setTimeout", script)(
    { workbench: bridge },
    document,
    () => 0,
    () => 0,
  );
  const rows = byId.get("rows") as Element;
  const buttons = (label: string) =>
    rows
      .all()
      .filter((one) => one.tag === "button" && one.textContent === label);
  const clickAway = () => away.forEach((fn) => fn({ target: rows }));
  return { html, byId, root, sent, shown, hooks, rows, buttons, clickAway };
}

function row(over: Partial<PageRow> = {}): PageRow {
  return {
    key: "github.com/orbit/api#7",
    title: "Retry the upload",
    url: "https://github.com/orbit/api/pull/7",
    repo: "orbit/api",
    number: 7,
    author: "Grace Hopper",
    at: Date.now() - 2 * 60 * 60 * 1000,
    draft: false,
    checks: { failed: 0, passed: 3, running: 0 },
    standing: "requested",
    session: null,
    refused: false,
    ...over,
  };
}

function data(rows: PageRow[], over: Partial<PageData> = {}): PageData {
  return {
    updated: Date.now(),
    troubles: [],
    rows,
    mine: [],
    chips: { none: [], sessions: {} },
    ...over,
  };
}

function mineRow(over: Partial<MineRow> = {}): MineRow {
  return {
    key: "github.com/orbit/api#50",
    title: "Cache the token",
    url: "https://github.com/orbit/api/pull/50",
    repo: "orbit/api",
    number: 50,
    head: "cache",
    draft: false,
    state: "ok",
    checks: { failed: 0, passed: 2, running: 0 },
    review: { kind: "approved", who: ["Grace"] },
    summary: "ready",
    ...over,
  };
}

/** The text of each chip on the row. */
function chipsOn(byId: Map<string, Element>): string[] {
  return (byId.get("chips") as Element).children.map((one) =>
    one.className === "fchip"
      ? (one.children[0]?.textContent ?? "")
      : `(${one.textContent})`,
  );
}

it("writes nothing as markup from a script, and its script parses", () => {
  const html = page();
  const script = /<script>([\s\S]*)<\/script>/.exec(html)?.[1] ?? "";
  expect(() => new Function(script)).not.toThrow();
  expect(script).not.toMatch(
    /innerHTML|outerHTML|insertAdjacentHTML|eval\(|document\.write/,
  );
  expect(html).toContain('id="asks"');
  expect(html).toContain("var(--workbench-bg");
});

it("says it is ready, and asks again on Refresh and Try again", () => {
  const { sent, byId } = load();
  expect(sent).toEqual([{ do: "ready" }]);
  byId.get("refresh")?.click();
  byId.get("again")?.click();
  expect(sent.slice(1)).toEqual([{ do: "refresh" }, { do: "refresh" }]);
});

it("draws a title and a name as text, however they are written", () => {
  const { hooks, rows } = load();
  const title = '<img src=x onerror="alert(1)">';
  hooks.data?.(data([row({ title, author: "<b>Mallory</b>" })]));
  const ttl = rows.all().find((one) => one.className === "ttl");
  expect(ttl?.textContent).toBe(title);
  expect(rows.all().some((one) => one.tag === "img")).toBe(false);
  expect(rows.textContent).toContain("by <b>Mallory</b>");
});

it("offers what each standing allows, and sends only the pull request's key", () => {
  const { hooks, buttons, sent, shown, byId } = load();
  hooks.data?.(
    data([
      row({ key: "a", standing: "requested" }),
      row({ key: "b", standing: "again" }),
      row({ key: "c", standing: "again-new" }),
      row({ key: "d", standing: "reviewing", session: "s1" }),
      row({ key: "e", standing: "ready", session: "s2" }),
      row({ key: "f", standing: "ready", session: null }),
      row({ key: "g", standing: "none" }),
    ]),
  );
  expect(byId.get("count")?.textContent).toBe("7");
  buttons("Start review").forEach((one) => one.click());
  buttons("Re-review")[0]?.click();
  buttons("Go to session")[0]?.click();
  buttons("Read review")[0]?.click();
  buttons("Open on GitHub")[0]?.click();
  expect(sent.slice(1)).toEqual([
    { do: "start", key: "a" },
    { do: "start", key: "c" },
    { do: "again", key: "b" },
    { do: "open", key: "g" },
  ]);
  expect(shown).toEqual(["s1", "s2"]);
  expect(buttons("Read review")).toHaveLength(1);
  const rows = byId.get("rows") as Element;
  expect(rows.textContent).toContain("In another project");
  expect(rows.textContent).toContain("Not a project here");
});

it("says what is in the way, follows the scheme, and takes only data with rows", () => {
  const { hooks, byId, root } = load();
  hooks.data?.(
    data([], {
      troubles: [
        { host: "github.com", text: "gh is not signed in to github.com" },
      ],
    }),
  );
  expect(byId.get("trouble")?.hidden).toBe(false);
  expect(byId.get("trouble-text")?.textContent).toBe(
    "gh is not signed in to github.com",
  );
  expect(byId.get("rows")?.textContent).toContain(
    "Nobody is waiting on a review from you.",
  );
  hooks.data?.({ rows: "no" });
  expect(byId.get("trouble-text")?.textContent).toBe(
    "gh is not signed in to github.com",
  );
  hooks.context?.({ scheme: "light" });
  expect(root.dataset.scheme).toBe("light");
  hooks.context?.({ scheme: "<x>" });
  expect(root.dataset.scheme).toBe("light");
});

it("opens a title as a link, on Enter and on Space", () => {
  const { hooks, rows, sent } = load();
  hooks.data?.(data([row({ key: "a" }), row({ key: "g", standing: "none" })]));
  const [ttl, plainTtl] = rows.all().filter((one) => one.className === "ttl");
  expect(ttl?.attributes.role).toBe("link");
  expect(ttl?.tabIndex).toBe(0);
  expect(plainTtl?.attributes.role).toBeUndefined();
  expect(ttl?.press("Enter")).toBe(true);
  expect(ttl?.press(" ")).toBe(true);
  expect(ttl?.press("a")).toBe(false);
  expect(sent.slice(1)).toEqual([
    { do: "open", key: "a" },
    { do: "open", key: "a" },
  ]);
});

it("names the session a review asked again goes to, or says it could not take the line", () => {
  const { hooks, rows, buttons } = load();
  hooks.data?.(
    data([row({ standing: "again", repo: "ghe.corp.example/orbit/api" })]),
  );
  expect(rows.textContent).toContain("Review #7 in orbit/api");
  expect(rows.textContent).not.toContain("Retry the upload: ");
  hooks.data?.(data([row({ standing: "again", refused: true })]));
  expect(rows.textContent).toContain(
    "The session could not take it now. Try again in a moment.",
  );
  expect(buttons("Re-review")[0]?.className).not.toContain("pressed");
});

it("lights the pull request a notification named", () => {
  const { hooks, rows } = load();
  hooks.data?.(data([row({ key: "a" }), row({ key: "b" })]));
  hooks.target?.("pr/b");
  const lit = rows.querySelectorAll(".hl");
  expect(lit.map((one) => one.dataset.key)).toEqual(["b"]);
});

it("draws the user's own pull requests, each naming its repository", () => {
  const { hooks, byId, sent } = load();
  hooks.data?.(data([], { mine: null }));
  expect(byId.get("mine-rows")?.textContent).toBe("Not read yet.");
  expect(byId.get("mine-count")?.textContent).toBe("");
  hooks.data?.(
    data([], {
      mine: [
        mineRow({
          title: "<b>Cache</b>",
          repo: "ghe.corp.example/orbit/api",
          state: "failed",
          review: { kind: "changes", who: ["Grace"] },
        }),
      ],
    }),
  );
  const mine = byId.get("mine-rows") as Element;
  expect(mine.textContent).toContain("<b>Cache</b>");
  expect(mine.textContent).toContain("Changes requested by Grace");
  expect(mine.textContent).toContain("ghe.corp.example/orbit/api #50");
  expect(byId.get("mine-count")?.textContent).toBe("1");
  mine
    .all()
    .find((one) => one.tag === "button")
    ?.click();
  expect(sent.slice(1)).toEqual([
    { do: "open", key: "github.com/orbit/api#50" },
  ]);
});

/** Rows in three repositories, and the user's own in two. */
function spread(chips: PageData["chips"]): PageData {
  return data(
    [
      row({ key: "a", repo: "orbit/api" }),
      row({ key: "b", repo: "orbit/sdk" }),
      row({ key: "c", repo: "ghe.corp.example/pay/ledger" }),
    ],
    {
      mine: [
        mineRow({ key: "m1", repo: "orbit/api" }),
        mineRow({ key: "m2", repo: "acme/tools" }),
      ],
      chips,
    },
  );
}

const keysIn = (rows: Element) =>
  rows.querySelectorAll(".orow").map((one) => one.dataset.key);

it("shows only the chips' repositories, those of the session on screen", () => {
  const { hooks, byId, rows } = load();
  hooks.context?.({ session: "s1" });
  hooks.data?.(
    spread({
      none: ["orbit/api"],
      sessions: { s1: ["Orbit/API", "orbit/sdk"], s2: [] },
    }),
  );
  expect(chipsOn(byId)).toEqual(["Orbit/API", "orbit/sdk"]);
  expect(keysIn(rows)).toEqual(["a", "b"]);
  expect(byId.get("count")?.textContent).toBe("2");
  expect(keysIn(byId.get("mine-rows") as Element)).toEqual(["m1"]);

  hooks.context?.({ session: "s2" });
  expect(chipsOn(byId)).toEqual(["(All repositories)"]);
  expect(keysIn(rows)).toEqual(["a", "b", "c"]);
  expect(keysIn(byId.get("mine-rows") as Element)).toEqual(["m1", "m2"]);

  hooks.context?.({ session: "elsewhere" });
  expect(chipsOn(byId)).toEqual(["orbit/api"]);
  hooks.context?.({ session: null });
  expect(chipsOn(byId)).toEqual(["orbit/api"]);
  expect(keysIn(rows)).toEqual(["a"]);
});

it("takes a chip away with its cross, and with none left shows every repository", () => {
  const { hooks, byId, rows, sent } = load();
  hooks.context?.({ session: "s1" });
  hooks.data?.(spread({ none: [], sessions: { s1: ["orbit/api"] } }));
  const chip = (byId.get("chips") as Element).children[0];
  const cross = chip?.children.find((one) => one.className === "clr");
  expect(cross?.title).toBe("Remove orbit/api");
  cross?.click();
  expect(sent.slice(1)).toEqual([{ do: "chips", session: "s1", repos: [] }]);
  expect(chipsOn(byId)).toEqual(["(All repositories)"]);
  expect(keysIn(rows)).toEqual(["a", "b", "c"]);
});

it("says nothing more than the chips, and nobody waiting when they leave no reviews", () => {
  const { hooks, byId } = load();
  hooks.data?.(spread({ none: ["acme/tools"], sessions: {} }));
  expect(chipsOn(byId)).toEqual(["acme/tools"]);
  expect(byId.get("rows")?.textContent).toBe(
    "Nobody is waiting on a review from you.",
  );
  expect(byId.get("count")?.textContent).toBe("");
  expect(keysIn(byId.get("mine-rows") as Element)).toEqual(["m2"]);
  hooks.data?.(spread({ none: ["orbit/web"], sessions: {} }));
  expect(byId.get("mine-rows")?.textContent).toBe(
    "You have no open pull requests here.",
  );
});

it("adds and takes away repositories in the picker, which stays open until Escape or a click away", () => {
  const { hooks, byId, rows, sent, clickAway } = load();
  hooks.context?.({ session: "s1" });
  hooks.data?.(spread({ none: [], sessions: { s1: ["orbit/sdk"] } }));
  const add = byId.get("add") as Element;
  const menu = byId.get("menu") as Element;
  const options = byId.get("options") as Element;
  add.click();
  expect(menu.hidden).toBe(false);
  expect(add.attributes["aria-expanded"]).toBe("true");
  expect(byId.get("find")?.focused).toBe(true);
  expect(offered(options)).toEqual([
    "orbit/sdk ✓",
    "acme/tools",
    "orbit/api",
    "ghe.corp.example/pay/ledger",
  ]);

  options.children[2]?.click();
  expect(sent.at(-1)).toEqual({
    do: "chips",
    session: "s1",
    repos: ["orbit/sdk", "orbit/api"],
  });
  expect(menu.hidden).toBe(false);
  expect(chipsOn(byId)).toEqual(["orbit/sdk", "orbit/api"]);
  expect(keysIn(rows)).toEqual(["a", "b"]);

  options.children[0]?.click();
  expect(sent.at(-1)).toEqual({
    do: "chips",
    session: "s1",
    repos: ["orbit/api"],
  });

  (byId.get("find") as Element).type_("LEDG");
  expect(offered(options)).toEqual(["ghe.corp.example/pay/ledger"]);
  menu.press("Enter");
  expect(chipsOn(byId)).toEqual(["orbit/api", "ghe.corp.example/pay/ledger"]);
  (byId.get("find") as Element).type_("nothing");
  expect(options.textContent).toBe("No repository matches.");

  expect(menu.press("Escape")).toBe(true);
  expect(menu.hidden).toBe(true);
  expect(add.attributes["aria-expanded"]).toBe("false");
  add.click();
  clickAway();
  expect(menu.hidden).toBe(true);
});

/** The picker's rows, a ticked one marked. */
function offered(options: Element): string[] {
  return options.children.map(
    (one) =>
      `${one.children[0]?.textContent}${one.attributes["aria-checked"] === "true" ? " ✓" : ""}`,
  );
}

it("keeps the picker's order while it is open, so the keys and the pointer stay on the row they are on", () => {
  const { hooks, byId, sent } = load();
  hooks.context?.({ session: "s1" });
  hooks.data?.(spread({ none: [], sessions: { s1: ["orbit/sdk"] } }));
  const menu = byId.get("menu") as Element;
  const options = byId.get("options") as Element;
  (byId.get("add") as Element).click();
  menu.press("ArrowDown");
  menu.press("ArrowDown");
  expect(options.children[2]?.className).toContain("focus");
  menu.press("Enter");
  expect(offered(options)).toEqual([
    "orbit/sdk ✓",
    "acme/tools",
    "orbit/api ✓",
    "ghe.corp.example/pay/ledger",
  ]);
  expect(options.children[2]?.className).toContain("focus");
  menu.press("Enter");
  expect(sent.slice(-2)).toEqual([
    { do: "chips", session: "s1", repos: ["orbit/sdk", "orbit/api"] },
    { do: "chips", session: "s1", repos: ["orbit/sdk"] },
  ]);

  hooks.data?.(
    spread({ none: [], sessions: { s1: ["orbit/sdk", "orbit/api"] } }),
  );
  expect(offered(options)[2]).toBe("orbit/api ✓");

  options.children[3]?.hover();
  expect(
    options.children.map((one) => one.className.includes("focus")),
  ).toEqual([false, false, false, true]);

  menu.press("Escape");
  (byId.get("add") as Element).click();
  expect(offered(options)).toEqual([
    "orbit/sdk ✓",
    "orbit/api ✓",
    "acme/tools",
    "ghe.corp.example/pay/ledger",
  ]);
});

it("keeps the picker's card where it opened while a tick moves the +, and on the page", () => {
  const { hooks, byId, root } = load();
  hooks.context?.({ session: "s1" });
  hooks.data?.(spread({ none: [], sessions: { s1: ["orbit/sdk"] } }));
  const top = byId.get("top") as Element;
  const add = byId.get("add") as Element;
  const menu = byId.get("menu") as Element;
  root.clientWidth = 900;
  top.box = () => ({ left: 20, top: 10, right: 880, bottom: 34, width: 860 });
  let plus = 372;
  add.box = () => ({
    left: plus,
    top: 10,
    right: plus + 22,
    bottom: 32,
    width: 22,
  });
  menu.box = () => {
    const left = 20 + Number.parseFloat(menu.style.left ?? "0");
    return { left, top: 44, right: left + 300, bottom: 364, width: 300 };
  };

  add.click();
  expect(menu.style).toMatchObject({ left: "352px", top: "28px" });
  plus = 612;
  menu.press("ArrowDown");
  menu.press("Enter");
  expect(menu.style).toMatchObject({ left: "352px", top: "28px" });

  menu.press("Escape");
  add.click();
  expect(menu.style).toMatchObject({ left: "572px", top: "28px" });
});

it("keeps the chips of a session the plugin does not know yet as the project's", () => {
  const { hooks, byId, sent } = load();
  hooks.context?.({ session: "new" });
  hooks.data?.(spread({ none: ["orbit/api"], sessions: {} }));
  const cross = (byId.get("chips") as Element).children[0]?.children[1];
  cross?.click();
  expect(sent.at(-1)).toEqual({ do: "chips", session: null, repos: [] });
});

it("shows the repository of a pull request a notification named that the chips leave out, without keeping it", () => {
  const { hooks, byId, rows, sent } = load();
  hooks.context?.({ session: "s1" });
  hooks.data?.(spread({ none: [], sessions: { s1: ["orbit/api"] } }));
  hooks.target?.("pr/b");
  expect(sent).toEqual([{ do: "ready" }]);
  expect(chipsOn(byId)).toEqual(["orbit/api", "orbit/sdk"]);
  expect(rows.querySelectorAll(".hl").map((one) => one.dataset.key)).toEqual([
    "b",
  ]);
  hooks.data?.(spread({ none: [], sessions: { s1: ["orbit/api"] } }));
  expect(chipsOn(byId)).toEqual(["orbit/api", "orbit/sdk"]);

  const chips = byId.get("chips") as Element;
  chips.children[1]?.children[1]?.click();
  expect(sent).toEqual([{ do: "ready" }]);
  expect(chipsOn(byId)).toEqual(["orbit/api"]);

  hooks.target?.("pr/b");
  chips.children[0]?.children[1]?.click();
  expect(sent.at(-1)).toEqual({ do: "chips", session: "s1", repos: [] });
  expect(chipsOn(byId)).toEqual(["(All repositories)"]);
  (byId.get("add") as Element).click();
  const options = byId.get("options") as Element;
  options.children[offered(options).indexOf("acme/tools")]?.click();
  expect(chipsOn(byId)).toEqual(["acme/tools"]);

  hooks.data?.(spread({ none: [], sessions: { s1: ["orbit/api"] } }));
  hooks.target?.("pr/b");
  hooks.context?.({ session: "s2" });
  hooks.context?.({ session: "s1" });
  expect(chipsOn(byId)).toEqual(["orbit/api"]);
});

it("says what is in the way only on a host a chip is on, or on any with none", () => {
  const { hooks, byId } = load();
  const troubles = [
    { host: "ghe.corp.example", text: "Not signed in to ghe.corp.example." },
  ];
  hooks.data?.(
    data([], { troubles, chips: { none: ["orbit/api"], sessions: {} } }),
  );
  expect(byId.get("trouble")?.hidden).toBe(true);
  hooks.data?.(
    data([], {
      troubles,
      chips: {
        none: ["orbit/api", "GHE.corp.example/pay/ledger"],
        sessions: {},
      },
    }),
  );
  expect(byId.get("trouble-text")?.textContent).toBe(
    "Not signed in to ghe.corp.example.",
  );
  hooks.data?.(data([], { troubles }));
  expect(byId.get("trouble")?.hidden).toBe(false);
});
