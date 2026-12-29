import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { pullKey, type Repo } from "./address.js";
import { detailOf, headerOf, rowsOf, timeOf } from "./app.js";
import {
  answer,
  queue,
  removed,
  merged,
  branchesOf,
  failed,
  fakeGh,
  FakeClock,
  fieldsOf,
  node,
  numbersOf,
  ok,
  REPO,
  session,
  settle,
  type Answer,
  type Call,
  type Node,
  type Script,
} from "./fake.test-helper.js";
import { Missing, type Run } from "./gh.js";
import type { Session } from "./mapping.js";
import { BASE_MS } from "./schedule.js";
import type { Tally } from "./standing.js";
import { Store } from "./store.js";
import {
  HOST_TRIES,
  HOSTS_MS,
  PUSHED_FOR_MS,
  PUSHED_MS,
  SETTLE_MS,
  Watch,
  WATCHED_MS,
} from "./watch.js";
import { GAP_MS, Watches } from "./watches.js";

const PROJECT = "/srv/orbit";
const TREE = "/srv/orbit/.worktrees/retry-upload";
const GHE: Repo = {
  host: "ghe.corp.example",
  owner: "platform",
  name: "infra",
};
const KEY = pullKey({ ...REPO, number: 42 });
const URL = "https://github.com/orbit/api/pull/42";

/** A GitHub that holds these pull requests and answers each read for what
    it asks, with the rest of the answer as given. Calls the test answers
    itself go first; one it leaves gets nothing. */
class Hub {
  pulls: Node[];
  rest: Answer;
  hosts: string[] = ["github.com"];
  other: ((call: Call) => Run | Error | undefined) | null = null;

  constructor(pulls: Node[] = [], rest: Answer = {}) {
    this.pulls = pulls;
    this.rest = rest;
  }

  readonly script: Script = (call) => {
    const own = this.other?.(call);
    if (own !== undefined) return own;
    const [first, second] = call.args;
    if (first === "auth" && second === "status") {
      return ok(
        JSON.stringify({
          hosts: Object.fromEntries(this.hosts.map((host) => [host, []])),
        }),
      );
    }
    if (first === "pr" && second === "merge") return ok("");
    if (first !== "api") return failed("not scripted");
    const host = call.args[call.args.indexOf("--hostname") + 1];
    const fields = fieldsOf(call.args);
    const here = this.pulls.filter((one) => {
      const repo = one.repo ?? REPO;
      return (
        repo.host === host &&
        repo.owner === fields.get("owner") &&
        repo.name === fields.get("name")
      );
    });
    return ok(
      answer({
        ...this.rest,
        numbers: numbersOf(call.args).map((number) => {
          const found = here.find((one) => one.number === number);
          return found === undefined ? null : node(found);
        }),
        branches: branchesOf(call.args).map((branch) =>
          here
            .filter((one) => (one.headRefName ?? "retry-upload") === branch)
            .map(node),
        ),
      }),
    );
  };
}

const made: string[] = [];
const open: Watch[] = [];

afterEach(async () => {
  // A read or a write on its way finishes before its folder goes.
  await Promise.all(
    open.splice(0).map((one) => {
      one.stop();
      return one.written();
    }),
  );
  for (const dir of made.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A watch over a GitHub of these pull requests, whose folders all have
    the remotes given, with what it tells the app written down. */
function watching(
  hub = new Hub(),
  listing = "remote.origin.url git@github.com:orbit/api.git\n",
) {
  const dir = mkdtempSync(join(tmpdir(), "github-watch-"));
  made.push(dir);
  const path = join(dir, "pulls.json");
  const store = new Store(path);
  const clock = new FakeClock();
  const gh = fakeGh(hub.script);
  const folds: string[] = [];
  const marks: [string, Tally | null][] = [];
  const notes: [string, string][] = [];
  const tells: [string, string][] = [];
  const looked: string[] = [];
  const watches = new Watches(clock, join(dir, "watches.json"));
  /** Why git fails to list any folder's remotes, while it does. */
  const git: { broken: string | null } = { broken: null };
  const watch = new Watch({
    gh,
    remotes: async (cwd) => {
      looked.push(cwd);
      if (git.broken !== null) throw new Error(git.broken);
      return listing;
    },
    store,
    clock,
    watches,
    out: {
      fold: (_project, id) => folds.push(id),
      mark: (_project, id, tally) => marks.push([id, tally]),
      notify: (_project, id, text) => notes.push([id, text]),
      tell: (id, text) => {
        tells.push([id, text]);
        return `t${tells.length}`;
      },
    },
  });
  open.push(watch);
  const reads = () => gh.calls.filter((call) => call.args[0] === "api");
  const detail = (id: string) => detailOf(watch.viewOf(id));
  return {
    set broken(why: string | null) {
      git.broken = why;
    },
    hub,
    watch,
    gh,
    clock,
    store,
    path,
    folds,
    marks,
    notes,
    tells,
    looked,
    reads,
    detail,
    dir,
  };
}

/** Tells a watch of sessions and lets the read that follows run. */
async function tell(
  at: ReturnType<typeof watching>,
  ...sessions: Session[]
): Promise<void> {
  for (const one of sessions) at.watch.told(one);
  await at.clock.move(SETTLE_MS);
}

function created(id: string, url = URL) {
  return {
    project: PROJECT,
    session: id,
    cwd: PROJECT,
    command: "gh pr create --fill",
    ok: true,
    output: `Creating pull request for retry-upload into main\n\n${url}\n`,
  };
}

it("shows the pull request a session made, read once from its repository, and keeps it on disk", async () => {
  const at = watching(new Hub([{ number: 42, checks: [{ name: "lint" }] }]));
  await tell(at, session({ id: "ada" }));
  expect(at.gh.calls).toEqual([]);
  expect(at.folds).toEqual([]);

  await at.watch.heard(created("ada"));

  expect(at.reads()).toHaveLength(1);
  const call = at.reads()[0] as Call;
  expect(call.args.slice(0, 4)).toEqual([
    "api",
    "graphql",
    "--hostname",
    "github.com",
  ]);
  expect(call.where.host).toBe("github.com");
  expect(numbersOf(call.args)).toEqual([42]);
  expect(rowsOf(at.watch.viewOf("ada")).map((row) => row.id)).toEqual([
    `pr:${KEY}`,
  ]);
  expect(at.detail("ada")).toBeNull();
  expect(headerOf(at.watch.viewOf("ada"))).toEqual([
    { id: "refresh", label: "Refresh" },
  ]);
  expect(at.folds).toEqual(["ada"]);
  expect(at.marks).toEqual([
    ["ada", { count: 1, state: "ok", label: "1 pull request, all well" }],
  ]);
  expect(at.clock.next).toBe(at.clock.now() + BASE_MS);

  const again = new Store(at.path);
  await again.load(at.clock.now());
  expect(again.claims().get("ada")).toEqual([KEY]);
});

/** Answers `gh pr view` with this pull request, made at this time. */
function viewing(hub: Hub, url: string, createdAt: string): void {
  hub.other = (call) =>
    call.args[0] === "pr" && call.args[1] === "view"
      ? ok(JSON.stringify({ url, createdAt }))
      : undefined;
}

const views = (at: ReturnType<typeof watching>) =>
  at.gh.calls.filter((call) => call.args[1] === "view");

/** A `gh pr create` whose output was held back, run in the worktree. */
function held(id: string) {
  return {
    ...created(id),
    command: "gh pr create --fill --head retry-upload",
    cwd: TREE,
    output: null,
  };
}

it("looks the pull request up where a create ran when its output was held back", async () => {
  const hub = new Hub([{ number: 42 }]);
  const at = watching(hub);
  viewing(hub, URL, "2026-11-20T10:29:00Z");

  await at.watch.heard(held("ada"));

  expect(views(at)).toEqual([
    {
      args: ["pr", "view", "retry-upload", "--json", "url,createdAt"],
      where: { cwd: TREE },
    },
  ]);
  expect(at.store.claims().get("ada")).toEqual([KEY]);
});

it("claims nothing it looked up that was made a while ago, or that another session has", async () => {
  const hub = new Hub([{ number: 42 }]);
  const at = watching(hub);
  await tell(at, session({ id: "ada" }), session({ id: "grace" }));

  viewing(hub, URL, "2026-11-20T10:15:00Z");
  await at.watch.heard(held("ada"));
  expect(at.store.claims().size).toBe(0);

  await at.watch.heard(created("grace"));
  viewing(hub, URL, "2026-11-20T10:29:00Z");
  await at.watch.heard(held("ada"));
  expect(at.store.claims()).toEqual(new Map([["grace", [KEY]]]));
  expect(at.watch.viewOf("ada").lines).toEqual([]);
});

it("takes nothing by looking from a made worktree whose branch shows it", async () => {
  const hub = new Hub([{ number: 42 }]);
  const at = watching(hub);
  await tell(
    at,
    session({ id: "ada", cwd: TREE, worktree: true, branch: "retry-upload" }),
    session({ id: "grace", cwd: TREE }),
  );
  expect(at.watch.viewOf("ada").lines.map((line) => line.pull.key)).toEqual([
    KEY,
  ]);

  viewing(hub, URL, "2026-11-20T10:29:00Z");
  await at.watch.heard(held("grace"));

  expect(at.store.claims().size).toBe(0);
  expect(at.watch.viewOf("ada").lines).toHaveLength(1);
  expect(at.watch.viewOf("grace").lines).toEqual([]);
});

it("claims nothing for a create that failed, or that found its pull request already there", async () => {
  const at = watching(new Hub([{ number: 42 }]));
  const exists = `a pull request for branch "retry-upload" into branch "main" already exists:\n${URL}\n`;

  await at.watch.heard({ ...created("ada"), ok: false, output: exists });
  await at.watch.heard({
    ...created("ada"),
    command: "gh pr create --fill; echo done",
    output: `${exists}done\n`,
  });
  await at.watch.heard({ ...held("ada"), ok: false });

  expect(views(at)).toEqual([]);
  expect(at.store.claims().size).toBe(0);
});

it("claims nothing for a merge, close or ready, whatever its output names", async () => {
  const hub = new Hub([{ number: 42 }, { number: 43 }]);
  const at = watching(hub);
  viewing(hub, URL, "2026-11-20T10:29:00Z");
  await tell(at, session({ id: "ada" }), session({ id: "grace" }));

  await at.watch.heard(created("ada"));
  await at.watch.heard({
    ...created("grace"),
    command: "gh pr merge 42",
    output: `✓ Squashed and merged pull request ${URL}\n`,
  });
  await at.watch.heard({
    ...created("grace"),
    command: "gh pr close 43",
    output: "✓ Closed pull request https://github.com/orbit/api/pull/43\n",
  });
  await at.watch.heard({
    ...created("grace"),
    command: "gh pr ready 43 --repo orbit/api",
    output: null,
  });
  await at.watch.heard({
    ...created("grace"),
    command: `gh pr merge ${URL} --squash`,
    output: "",
  });

  expect(views(at)).toEqual([]);
  expect(at.store.claims()).toEqual(new Map([["ada", [KEY]]]));
  expect(at.watch.viewOf("grace").lines).toEqual([]);
});

it("shows a made worktree the pull requests of its branch, and never a plain folder on the same branch", async () => {
  const at = watching(new Hub([{ number: 42 }]));

  await tell(
    at,
    session({ id: "ada", cwd: TREE, worktree: true, branch: "retry-upload" }),
    session({
      id: "grace",
      cwd: TREE,
      worktree: false,
      branch: "retry-upload",
    }),
  );

  expect(at.looked).toEqual([TREE]);
  expect(at.reads()).toHaveLength(1);
  expect(branchesOf((at.reads()[0] as Call).args)).toEqual(["retry-upload"]);
  expect(numbersOf((at.reads()[0] as Call).args)).toEqual([]);
  expect(at.watch.viewOf("ada").lines.map((line) => line.pull.key)).toEqual([
    KEY,
  ]);
  expect(at.watch.viewOf("grace").lines).toEqual([]);
  expect(at.folds).toEqual(["ada"]);
});

it("reads the sessions told together in one call per repository", async () => {
  const at = watching(
    new Hub([{ number: 42 }, { number: 43, headRefName: "fix-auth" }]),
  );

  at.watch.told(
    session({ id: "ada", cwd: TREE, worktree: true, branch: "retry-upload" }),
  );
  await at.clock.move(SETTLE_MS / 2);
  at.watch.told(
    session({
      id: "grace",
      cwd: "/srv/orbit/.worktrees/fix-auth",
      worktree: true,
      branch: "fix-auth",
    }),
  );
  await at.clock.move(SETTLE_MS / 2);

  expect(at.reads()).toHaveLength(1);
  expect(branchesOf((at.reads()[0] as Call).args)).toEqual([
    "retry-upload",
    "fix-auth",
  ]);
  expect(
    at.watch.viewOf("grace").lines.map((line) => line.pull.number),
  ).toEqual([43]);
});

it("looks a branch up on another host only when gh says it is signed in there, and asks again a while later", async () => {
  const hub = new Hub([{ number: 9, repo: GHE }]);
  const listing = "remote.origin.url git@ghe.corp.example:platform/infra.git\n";
  const at = watching(hub, listing);
  const tree = session({
    id: "ada",
    cwd: TREE,
    worktree: true,
    branch: "retry-upload",
  });
  const asked = () =>
    at.gh.calls.filter((call) => call.args[0] === "auth").length;

  await tell(at, tree);
  expect(at.gh.calls.map((call) => call.args.slice(0, 2))).toEqual([
    ["auth", "status"],
  ]);
  expect(at.folds).toEqual([]);

  hub.hosts = ["github.com", "GHE.corp.example"];
  await at.clock.move(HOSTS_MS);

  expect(asked()).toBe(2);
  const reads = at.reads();
  expect(reads).toHaveLength(1);
  expect((reads[0] as Call).args.slice(2, 4)).toEqual([
    "--hostname",
    "ghe.corp.example",
  ]);
  expect(at.watch.viewOf("ada").lines.map((line) => line.pull.url)).toEqual([
    "https://ghe.corp.example/platform/infra/pull/9",
  ]);

  await at.clock.move(BASE_MS);
  expect(asked()).toBe(2);
  expect(at.reads()).toHaveLength(2);

  await at.watch.refresh();
  expect(asked()).toBe(3);
});

it("stops asking gh of its hosts for a made worktree on a host it is not signed in to after a few tries, until Refresh", async () => {
  const listing = "remote.origin.url git@gitlab.example:platform/infra.git\n";
  const at = watching(new Hub(), listing);
  const tree = (id: string, cwd: string) =>
    session({ id, cwd, worktree: true, branch: "retry-upload" });
  const asked = () =>
    at.gh.calls.filter((call) => call.args[0] === "auth").length;

  await tell(at, tree("ada", TREE));
  for (let at_ = 1; at_ < HOST_TRIES; at_++) {
    expect(at.clock.waiting).toBe(1);
    await at.clock.move(HOSTS_MS);
  }
  expect(asked()).toBe(HOST_TRIES);
  expect(at.clock.waiting).toBe(0);

  await at.clock.move(HOSTS_MS * 6);
  await tell(at, tree("grace", `${TREE}-2`));
  expect(asked()).toBe(HOST_TRIES);
  expect(at.clock.waiting).toBe(0);
  expect(at.reads()).toEqual([]);

  await at.watch.refresh();
  expect(asked()).toBe(HOST_TRIES + 1);
  expect(at.clock.waiting).toBe(1);
});

it("says on the fold when gh is not signed in to a host, with the command to run", async () => {
  const hub = new Hub();
  hub.other = (call) => (call.args[0] === "api" ? failed("", 4) : undefined);
  const at = watching(hub);

  await at.watch.heard(
    created("ada", "https://ghe.corp.example/platform/infra/pull/9"),
  );

  expect(at.detail("ada")).toBe(
    "Not signed in to ghe.corp.example. Run gh auth login --hostname ghe.corp.example in a terminal, then Try again.",
  );
  expect(headerOf(at.watch.viewOf("ada"))).toEqual([
    { id: "refresh", label: "Try again" },
  ]);
  expect(at.folds).toEqual(["ada"]);
  expect(at.clock.waiting).toBe(0);

  hub.other = null;
  hub.pulls = [{ number: 9, repo: GHE }];
  await at.watch.refresh();
  expect(at.detail("ada")).toBeNull();
});

it("says on the fold when gh is not on the PATH", async () => {
  const hub = new Hub();
  hub.other = () => new Missing();
  const at = watching(hub);

  await at.watch.heard(created("ada"));

  expect(at.detail("ada")).toBe(
    "gh is not on the PATH. Install the GitHub CLI (cli.github.com), then Try again.",
  );
});

it("says on the fold when gh failed, and tries again on its timer", async () => {
  const hub = new Hub([{ number: 42 }]);
  hub.other = (call) =>
    call.args[0] === "api" ? failed("HTTP 502: Bad Gateway") : undefined;
  const at = watching(hub);

  await at.watch.heard(created("ada"));
  expect(at.detail("ada")).toBe(
    "gh failed on github.com: HTTP 502: Bad Gateway",
  );
  expect(at.clock.next).toBe(at.clock.now() + BASE_MS);

  hub.other = null;
  await at.clock.move(BASE_MS);
  expect(at.detail("ada")).toBeNull();
});

it("leaves a host with few calls left alone until its limit lifts, and goes on reading the others", async () => {
  const hub = new Hub([{ number: 42 }, { number: 9, repo: GHE }], {
    remaining: 40,
    resetAt: "2026-11-20T10:42:00Z",
  });
  const at = watching(hub);
  const lifts = Date.parse("2026-11-20T10:42:01Z");
  const readOf = (host: string) =>
    at.reads().filter((call) => call.where.host === host).length;

  await at.watch.heard(created("ada"));

  expect(at.watch.viewOf("ada").lines).toHaveLength(1);
  expect(at.detail("ada")).toBeNull();
  expect(at.clock.next).toBe(at.clock.now() + BASE_MS);

  hub.rest = {};
  await at.watch.heard(
    created("grace", "https://ghe.corp.example/platform/infra/pull/9"),
  );
  await at.clock.move(BASE_MS);

  expect(readOf("github.com")).toBe(1);
  expect(readOf("ghe.corp.example")).toBe(2);
  expect(at.watch.viewOf("ada").lines).toHaveLength(1);
  expect(at.detail("ada")).toBe(
    `Rate limited on github.com until ${timeOf(lifts)}.`,
  );
  expect(at.detail("grace")).toBeNull();

  await at.clock.move(lifts - at.clock.now());
  expect(readOf("github.com")).toBe(2);
  expect(at.detail("ada")).toBeNull();
});

it("sends a fold and a mark again only when what they show changed", async () => {
  const hub = new Hub([
    {
      number: 42,
      checks: [{ name: "lint", status: "IN_PROGRESS", conclusion: null }],
    },
  ]);
  const at = watching(hub);

  await at.watch.heard(created("ada"));
  await at.clock.move(BASE_MS);
  expect(at.reads()).toHaveLength(2);
  expect(at.folds).toEqual(["ada"]);
  expect(at.marks.map(([, tally]) => tally?.state)).toEqual(["busy"]);

  hub.pulls = [
    { number: 42, checks: [{ name: "lint", conclusion: "FAILURE" }] },
  ];
  await at.clock.move(BASE_MS * 1.5);
  expect(at.folds).toEqual(["ada", "ada"]);
  expect(at.marks.map(([, tally]) => tally?.state)).toEqual(["busy", "failed"]);
});

it("tells the session once when its checks fail, and nothing of how it stood when first read", async () => {
  const hub = new Hub([
    {
      number: 42,
      checks: [{ name: "test", conclusion: "FAILURE" }],
      reviewDecision: "CHANGES_REQUESTED",
      reviews: [
        {
          login: "grace",
          state: "CHANGES_REQUESTED",
          submittedAt: "2026-11-20T10:00:00Z",
        },
      ],
    },
  ]);
  const at = watching(hub);

  await at.watch.heard(created("ada"));
  expect(at.notes).toEqual([]);

  hub.pulls = [
    {
      number: 42,
      headRefOid: "d4e5f6",
      checks: [{ name: "lint", conclusion: "FAILURE" }],
    },
  ];
  await at.watch.refresh();
  await at.watch.refresh();
  expect(at.notes).toEqual([["ada", "#42 check failed: lint"]]);

  hub.pulls = [{ number: 42, state: "MERGED", headRefOid: "d4e5f6" }];
  await at.watch.refresh();
  expect(at.notes).toEqual([
    ["ada", "#42 check failed: lint"],
    ["ada", "#42 merged into main"],
  ]);
});

it("shows and tells a pull request only to the session that made it when the app names no session that started it", async () => {
  const hub = new Hub([{ number: 43, headRefName: "fix-auth" }]);
  const at = watching(hub);
  const key = pullKey({ ...REPO, number: 43 });
  await tell(
    at,
    session({ id: "lead" }),
    session({
      id: "child",
      cwd: "/srv/orbit/.worktrees/fix-auth",
      branch: "fix-auth",
    }),
  );

  await at.watch.heard(
    created("child", "https://github.com/orbit/api/pull/43"),
  );

  expect(at.watch.viewOf("child").lines.map((line) => line.pull.key)).toEqual([
    key,
  ]);
  expect(at.watch.viewOf("lead").lines).toEqual([]);
  expect(at.folds).toEqual(["child"]);
  expect(at.marks.map(([id]) => id)).toEqual(["child"]);
  await expect(at.watch.merge("lead", key)).rejects.toThrow(
    "that pull request is no longer shown",
  );

  hub.pulls = [
    {
      number: 43,
      headRefName: "fix-auth",
      checks: [{ name: "lint", conclusion: "FAILURE" }],
    },
  ];
  await at.watch.refresh();
  expect(at.notes).toEqual([["child", "#43 check failed: lint"]]);

  at.watch.ended("child");
  hub.pulls = [
    {
      number: 43,
      headRefName: "fix-auth",
      state: "CLOSED",
      closedAt: "2026-11-20T10:31:00Z",
    },
  ];
  await at.watch.refresh();

  expect(at.notes).toEqual([["child", "#43 check failed: lint"]]);
  expect(at.folds).toEqual(["child", "child"]);
});

const JITTER = pullKey({ ...REPO, number: 51 });
const FIXER = pullKey({ ...REPO, number: 53 });

/** Lead's own #42, #51 by a session it started, and #53 by one that
    session started in turn. */
async function family(at: ReturnType<typeof watching>): Promise<void> {
  await tell(
    at,
    session({ id: "lead", name: "Lead" }),
    session({ id: "jitter", startedBy: "lead", name: "Author: jitter" }),
    session({
      id: "fixer",
      startedBy: "jitter",
      name: null,
      cwd: "/srv/orbit/.worktrees/fix-flaky",
      worktree: true,
      branch: "fix-flaky",
    }),
  );
  await at.watch.heard(created("lead"));
  await at.watch.heard(
    created("jitter", "https://github.com/orbit/api/pull/51"),
  );
}

const keysOf = (lines: { pull: { key: string } }[] | undefined) =>
  (lines ?? []).map((line) => line.pull.key);

it("shows a starter the pull requests of the sessions it started, at any depth, apart from its own", async () => {
  const hub = new Hub([
    { number: 42 },
    { number: 51, headRefName: "retry-jitter" },
    { number: 53, headRefName: "fix-flaky" },
  ]);
  const at = watching(hub);
  await family(at);

  const lead = at.watch.viewOf("lead");
  expect(keysOf(lead.lines)).toEqual([KEY]);
  expect(keysOf(lead.started)).toEqual([JITTER, FIXER]);
  expect(lead.started?.map((line) => line.by)).toEqual([
    { name: "Author: jitter", branch: null, ended: false, through: null },
    {
      name: null,
      branch: "fix-flaky",
      ended: false,
      through: "Author: jitter",
    },
  ]);
  expect(keysOf(at.watch.viewOf("jitter").lines)).toEqual([JITTER]);
  expect(keysOf(at.watch.viewOf("jitter").started)).toEqual([FIXER]);
  expect(keysOf(at.watch.viewOf("fixer").lines)).toEqual([FIXER]);
  expect(at.watch.viewOf("fixer").started).toEqual([]);

  const mark = at.marks.filter(([id]) => id === "lead").at(-1)?.[1];
  expect(mark).toEqual({
    count: 3,
    state: "ok",
    label: "3 open pull requests, 2 from sessions it started: all well",
  });
  expect(at.watch.urlOf("lead", FIXER)).toBe(
    "https://github.com/orbit/api/pull/53",
  );
});

it("tells a change to the session that made the pull request, and once it ended to the nearest running one up the chain", async () => {
  const hub = new Hub([{ number: 42 }, { number: 51 }]);
  const at = watching(hub);
  await family(at);
  const failing = (n: number, check: string) => ({
    number: n,
    headRefOid: `${check}-${n}`,
    checks: [{ name: check, conclusion: "FAILURE" }],
  });

  hub.pulls = [{ number: 42 }, failing(51, "test")];
  await at.watch.refresh();
  expect(at.notes).toEqual([["jitter", "#51 check failed: test"]]);

  at.watch.ended("jitter", session({ id: "jitter", startedBy: "lead" }));
  expect(at.watch.viewOf("lead").started?.[0]?.by.ended).toBe(true);
  hub.pulls = [{ number: 42 }, failing(51, "lint")];
  await at.watch.refresh();
  expect(at.notes.at(-1)).toEqual(["lead", "#51 check failed: lint"]);
  expect(keysOf(at.watch.viewOf("lead").started)).toEqual([JITTER]);
});

it("keeps who started whom across a restart, so an ended session's pull requests stay with its starter", async () => {
  const hub = new Hub([
    { number: 42 },
    { number: 51 },
    { number: 53, headRefName: "fix-flaky" },
  ]);
  const first = watching(hub);
  await family(first);
  // The worktree's pull request is kept as a claim once read.
  expect(first.store.claims().get("fixer")).toEqual([FIXER]);
  first.watch.stop();
  await first.store.save();

  const store = new Store(first.path);
  const clock = new FakeClock();
  const watch = new Watch({
    gh: fakeGh(hub.script),
    remotes: async () => "",
    store,
    clock,
    out: { fold: () => {}, mark: () => {}, notify: () => {} },
  });
  open.push(watch);
  await watch.start();
  watch.told(session({ id: "lead", name: "Lead" }));
  await clock.move(SETTLE_MS);

  const lead = watch.viewOf("lead");
  expect(keysOf(lead.started)).toEqual([JITTER, FIXER]);
  expect(lead.started?.map((line) => line.by)).toEqual([
    { name: "Author: jitter", branch: null, ended: true, through: null },
    {
      name: null,
      branch: "fix-flaky",
      ended: true,
      through: "Author: jitter",
    },
  ]);
});

it("follows a starter that went on under a new id, and a name that changed", async () => {
  const hub = new Hub([{ number: 42 }, { number: 51 }]);
  const at = watching(hub);
  await family(at);

  await tell(
    at,
    session({ id: "lead-2", name: "Lead" }),
    session({ id: "jitter", startedBy: "lead-2", name: "Jitter" }),
  );
  expect(at.watch.viewOf("lead").started).toEqual([]);
  expect(at.watch.viewOf("lead-2").started?.[0]?.by.name).toBe("Jitter");

  // A line naming no starter keeps the one known.
  await tell(at, session({ id: "jitter", name: "Jitter" }));
  expect(keysOf(at.watch.viewOf("lead-2").started)).toEqual([JITTER]);
});

it("watches a started session's pull request for the starter, and leaves it the maker's", async () => {
  const hub = new Hub([{ number: 42 }, { number: 51 }]);
  const at = watching(hub);
  await family(at);

  await at.watch.watchPull("lead", PROJECT, JITTER.split("#")[1], null, "user");
  expect(at.watch.watchOf("lead", JITTER)).toBe(true);
  expect(at.store.claims().get("jitter")).toEqual([JITTER]);
  expect(at.store.claims().get("lead")).toEqual([KEY]);
  expect(at.watch.viewOf("lead").started?.[0]?.watch).not.toBeNull();
});

it("gives a worktree's pull request to the session that goes on there under a new id", async () => {
  const hub = new Hub([
    { number: 42 },
    { number: 51 },
    { number: 53, headRefName: "fix-flaky" },
  ]);
  const at = watching(hub);
  await family(at);
  expect(at.store.claims().get("fixer")).toEqual([FIXER]);

  at.watch.ended("fixer");
  await tell(
    at,
    session({
      id: "fixer-2",
      startedBy: "jitter",
      cwd: "/srv/orbit/.worktrees/fix-flaky",
      worktree: true,
      branch: "fix-flaky",
    }),
  );

  expect(at.store.claims().get("fixer")).toBeUndefined();
  expect(keysOf(at.watch.viewOf("fixer-2").lines)).toEqual([FIXER]);
  const row = at.watch
    .viewOf("lead")
    .started?.find((one) => one.pull.key === FIXER);
  expect(row?.by.ended).toBe(false);
});

it("claims nothing for a worktree's pull request merged or closed too long ago to show", async () => {
  const hub = new Hub([
    { number: 42 },
    { number: 51 },
    {
      number: 53,
      headRefName: "fix-flaky",
      state: "MERGED",
      closedAt: "2026-11-01T10:00:00Z",
    },
  ]);
  const at = watching(hub);
  await family(at);
  const saved = () => readFileSync(at.path, "utf8");

  await at.watch.refresh();
  const before = saved();
  await at.watch.refresh();
  await at.watch.written();

  expect(at.store.claims().get("fixer")).toBeUndefined();
  expect(saved()).toBe(before);
});

it("draws and reads for a starter when a session it started is first told as it ends", async () => {
  const hub = new Hub([{ number: 42 }, { number: 51 }, { number: 57 }]);
  const at = watching(hub);
  await family(at);
  const late = pullKey({ ...REPO, number: 57 });
  at.store.claim("late", late, at.clock.now(), true);
  const folds = at.folds.length;

  at.watch.ended("late", session({ id: "late", startedBy: "lead" }));
  await at.clock.move(SETTLE_MS);

  expect(at.folds.slice(folds)).toContain("lead");
  expect(keysOf(at.watch.viewOf("lead").started)).toContain(late);
});

it("moves the sessions a starter stopped to its new id when it goes on from its notes", async () => {
  const hub = new Hub([
    { number: 42 },
    { number: 51 },
    { number: 53, headRefName: "fix-flaky" },
    { number: 57 },
  ]);
  const at = watching(hub);
  await family(at);
  const doc = pullKey({ ...REPO, number: 57 });
  await tell(at, session({ id: "doc", startedBy: "lead" }));
  await at.watch.heard(created("doc", "https://github.com/orbit/api/pull/57"));
  at.watch.ended("doc", session({ id: "doc", startedBy: "lead" }));
  at.watch.ended("lead");

  // A session it started that runs is told again with the new id.
  await tell(
    at,
    session({ id: "lead-2", name: "Lead" }),
    session({ id: "jitter", startedBy: "lead-2", name: "Author: jitter" }),
  );
  expect(keysOf(at.watch.viewOf("lead-2").started)).toEqual([
    JITTER,
    FIXER,
    doc,
  ]);

  // The app says which session one goes on from.
  at.watch.ended("lead-2");
  at.watch.ended("jitter", session({ id: "jitter", startedBy: "lead-2" }));
  await tell(at, session({ id: "lead-3", continues: "lead-2" }));
  expect(keysOf(at.watch.viewOf("lead-3").started)).toEqual([
    JITTER,
    FIXER,
    doc,
  ]);
});

it("watches the session's own only open pull request before those of the sessions it started", async () => {
  const hub = new Hub([{ number: 42 }, { number: 51 }, { number: 53 }]);
  const at = watching(hub);
  await family(at);
  await at.watch.heard(
    created("fixer", "https://github.com/orbit/api/pull/53"),
  );

  const own = await at.watch.watchPull("jitter", PROJECT, null, null, "agent");
  expect(own.number).toBe(51);
  const lone = await at.watch.watchPull("lead", PROJECT, "", null, "agent");
  expect(lone.number).toBe(42);
});

/** What GitHub answers for a repository that was deleted, and for one the
    account gh uses cannot see. */
const NOT_FOUND: Run = {
  code: 1,
  stderr:
    "GraphQL: Could not resolve to a Repository with the name 'orbit/api'. (repository)",
  stdout: JSON.stringify({
    data: { repository: null },
    errors: [
      {
        type: "NOT_FOUND",
        path: ["repository"],
        message: "Could not resolve to a Repository with the name 'orbit/api'.",
      },
    ],
  }),
};

it("keeps the claims in a repository GitHub cannot find, and leaves it unread until Refresh", async () => {
  const hub = new Hub([{ number: 42 }]);
  const at = watching(hub);
  await at.watch.heard(created("ada"));
  expect(at.clock.waiting).toBe(1);

  hub.other = (call) => (call.args[0] === "api" ? NOT_FOUND : undefined);
  await at.watch.refresh();

  expect(at.watch.viewOf("ada").lines).toEqual([]);
  expect(at.detail("ada")).toBe(
    "github.com cannot find orbit/api: it was deleted, or the account gh uses cannot see it. Try again once it can.",
  );
  expect(headerOf(at.watch.viewOf("ada"))).toEqual([
    { id: "refresh", label: "Try again" },
  ]);
  expect(at.marks.at(-1)).toEqual(["ada", null]);
  expect(at.clock.waiting).toBe(0);
  expect(at.store.claims()).toEqual(new Map([["ada", [KEY]]]));
  const again = new Store(at.path);
  await again.load(at.clock.now());
  expect(again.claims()).toEqual(new Map([["ada", [KEY]]]));

  const reads = at.reads().length;
  await tell(at, session({ id: "grace" }));
  expect(at.reads()).toHaveLength(reads);

  hub.other = null;
  await at.watch.refresh();

  expect(at.reads()).toHaveLength(reads + 1);
  expect(at.watch.viewOf("ada").lines.map((line) => line.pull.key)).toEqual([
    KEY,
  ]);
  expect(at.detail("ada")).toBeNull();
  expect(at.notes).toEqual([]);
  expect(at.clock.waiting).toBe(1);
});

it("reads a repository GitHub could not find again once a session makes a pull request in it", async () => {
  const hub = new Hub([{ number: 42 }, { number: 43 }]);
  const at = watching(hub);
  await at.watch.heard(created("ada"));
  hub.other = (call) => (call.args[0] === "api" ? NOT_FOUND : undefined);
  await at.watch.refresh();
  expect(at.watch.viewOf("ada").trouble?.kind).toBe("gone");

  hub.other = null;
  await at.watch.heard(created("ada", "https://github.com/orbit/api/pull/43"));

  expect(at.watch.viewOf("ada").lines.map((line) => line.pull.number)).toEqual([
    42, 43,
  ]);
  expect(at.detail("ada")).toBeNull();
});

it("says a repository failed only on the sessions with pull requests in it", async () => {
  const WEB: Repo = { host: "github.com", owner: "orbit", name: "web" };
  const hub = new Hub([{ number: 42 }, { number: 5, repo: WEB }]);
  hub.other = (call) =>
    call.args[0] === "api" && fieldsOf(call.args).get("name") === "web"
      ? failed("HTTP 502: Bad Gateway")
      : undefined;
  const at = watching(hub);

  await at.watch.heard(created("ada", "https://github.com/orbit/web/pull/5"));
  await at.watch.heard(created("grace"));

  expect(at.detail("ada")).toBe(
    "gh failed on github.com: HTTP 502: Bad Gateway",
  );
  expect(at.detail("grace")).toBeNull();
  expect(at.watch.viewOf("grace").lines).toHaveLength(1);
  expect(headerOf(at.watch.viewOf("grace"))).toEqual([
    { id: "refresh", label: "Refresh" },
  ]);
});

it("stops its timer once no open pull request is shown", async () => {
  const hub = new Hub([{ number: 42 }]);
  const at = watching(hub);
  await at.watch.heard(created("ada"));
  expect(at.clock.waiting).toBe(1);

  hub.pulls = [
    {
      number: 42,
      state: "MERGED",
      mergedAt: "2026-11-20T10:31:00Z",
      closedAt: "2026-11-20T10:31:00Z",
    },
  ];
  await at.watch.refresh();

  expect(at.clock.waiting).toBe(0);
  expect(at.marks.at(-1)).toEqual(["ada", null]);
  expect(at.watch.viewOf("ada").lines.map((one) => one.pull.state)).toEqual([
    "MERGED",
  ]);
});

it("merges with the repository's method, on the head that was read, and reads again", async () => {
  const at = watching(
    new Hub([{ number: 42 }], {
      method: "REBASE",
      allowed: ["squash", "rebase"],
    }),
  );
  await at.watch.heard(created("ada"));

  await at.watch.merge("ada", KEY);
  await at.clock.move(0);

  const merges = at.gh.calls.filter((call) => call.args[1] === "merge");
  expect(merges).toHaveLength(1);
  expect(merges[0]?.args).toEqual([
    "pr",
    "merge",
    URL,
    "--rebase",
    "--match-head-commit",
    "a1b2c3",
  ]);
  expect(merges[0]?.where.host).toBe("github.com");
  expect(at.reads()).toHaveLength(2);
});

it("says what gh said when a merge fails", async () => {
  const hub = new Hub([{ number: 42 }]);
  const at = watching(hub);
  await at.watch.heard(created("ada"));
  hub.other = (call) =>
    call.args[1] === "merge"
      ? failed(
          "GraphQL: Head branch was modified. Review and try the merge again.",
        )
      : undefined;

  await expect(at.watch.merge("ada", KEY)).rejects.toThrow(
    "GraphQL: Head branch was modified. Review and try the merge again.",
  );
});

it("merges nothing that cannot be merged as it is, or that the fold no longer shows", async () => {
  const at = watching(new Hub([{ number: 42 }], { permission: "READ" }));
  await at.watch.heard(created("ada"));

  await expect(at.watch.merge("ada", KEY)).rejects.toThrow(
    "#42 cannot be merged as it is",
  );
  await expect(
    at.watch.merge("ada", pullKey({ ...REPO, number: 99 })),
  ).rejects.toThrow("that pull request is no longer shown");
  await expect(at.watch.merge("grace", KEY)).rejects.toThrow(
    "that pull request is no longer shown",
  );
  expect(at.gh.calls.some((call) => call.args[1] === "merge")).toBe(false);
});

it("shows nothing for the project as a whole", async () => {
  const at = watching(new Hub([{ number: 42 }]));
  await at.watch.heard(created("ada"));

  expect(at.watch.viewOf(null)).toEqual({
    lines: [],
    trouble: null,
    need: null,
  });
});

it("keeps what a session claimed across a restart", async () => {
  const first = watching(new Hub([{ number: 42 }]));
  await first.watch.heard(created("ada"));
  first.watch.stop();

  const store = new Store(first.path);
  const clock = new FakeClock();
  const gh = fakeGh(new Hub([{ number: 42 }]).script);
  const folds: string[] = [];
  const watch = new Watch({
    gh,
    remotes: async () => "",
    store,
    clock,
    out: { fold: (_p, id) => folds.push(id), mark: () => {}, notify: () => {} },
  });
  open.push(watch);
  await watch.start();
  watch.told(session({ id: "ada" }));
  await clock.move(SETTLE_MS);

  expect(folds).toEqual(["ada"]);
  expect(watch.viewOf("ada").lines.map((line) => line.pull.key)).toEqual([KEY]);
});

it("checks at the start that gh is there and signed in, and says nothing when it is", async () => {
  const at = watching();
  await at.watch.start();

  expect(at.watch.viewOf(null).need).toBeNull();
  expect(at.gh.calls.map((call) => call.args)).toEqual([
    ["auth", "status", "--json", "hosts"],
  ]);
});

it("finds gh missing at the start, and again after Check again", async () => {
  const hub = new Hub();
  hub.other = () => new Missing();
  const at = watching(hub);
  await at.watch.start();
  expect(at.watch.viewOf(null).need).toBe("missing");
  expect(at.watch.viewOf("ada").need).toBeNull();

  hub.other = null;
  await at.watch.refresh();
  expect(at.watch.viewOf(null).need).toBeNull();
});

it("finds gh signed out, whether it says so with no hosts, an expired token or a plain message", async () => {
  const hub = new Hub();
  const at = watching(hub);

  hub.hosts = [];
  await at.watch.start();
  expect(at.watch.viewOf(null).need).toBe("signed-out");

  hub.other = () =>
    ok(JSON.stringify({ hosts: { "github.com": [{ state: "error" }] } }));
  await at.watch.check();
  expect(at.watch.viewOf(null).need).toBe("signed-out");

  hub.other = () =>
    failed(
      "You are not logged into any GitHub hosts. To log in, run: gh auth login",
    );
  await at.watch.check();
  expect(at.watch.viewOf(null).need).toBe("signed-out");

  hub.other = () => failed("something else broke");
  await at.watch.check();
  expect(at.watch.viewOf(null).need).toBeNull();
});

it("reads the hosts once for the check and the first read after it", async () => {
  const hub = new Hub();
  const at = watching(hub);
  await at.watch.start();
  await tell(at, session({ id: "ada" }));

  expect(at.gh.calls.filter((call) => call.args[0] === "auth")).toHaveLength(1);
});

/** A watch with "ada"'s pull request #42 read and shown, ready to tell. */
async function madeBy(hub: Hub) {
  const at = watching(hub);
  await tell(at, session({ id: "ada" }));
  await at.watch.heard(created("ada"));
  at.watch.ready();
  return at;
}

it("watches the session's only open pull request for the agent, and tells nothing when nothing needs action", async () => {
  const at = await madeBy(
    new Hub([{ number: 42, checks: [{ name: "test" }] }]),
  );

  const ref = await at.watch.watchPull(
    "ada",
    PROJECT,
    undefined,
    "Merge once green.",
    "agent",
  );
  expect(ref).toMatchObject({ owner: "orbit", name: "api", number: 42 });
  await settle();
  expect(at.tells).toEqual([]);
  const [line] = at.watch.viewOf("ada").lines;
  expect(line?.watch).toEqual({
    since: at.clock.now(),
    by: "agent",
    instructions: "Merge once green.",
  });
  expect(at.marks.at(-1)).toEqual(["ada", null]);
});

it("finds the pull request the agent names by number, owner/repo#number or address, and says which it could mean", async () => {
  const at = await madeBy(
    new Hub([
      { number: 42 },
      { number: 45 },
      { number: 3, repo: { host: "github.com", owner: "orbit", name: "web" } },
      {
        number: 9,
        repo: { host: "ghe.corp.example", owner: "platform", name: "infra" },
      },
    ]),
  );
  await at.watch.heard(created("ada", "https://github.com/orbit/api/pull/45"));

  await expect(
    at.watch.watchPull("ada", PROJECT, undefined, null, "agent"),
  ).rejects.toThrow(
    "This session has 2 open pull requests, #42 in orbit/api and #45 in orbit/api. Name one with pr.",
  );
  await expect(
    at.watch.watchPull("ada", PROJECT, 7, null, "agent"),
  ).rejects.toThrow(
    "Could not watch #7 in orbit/api: github.com has no such pull request. Nothing is watched. It was looked for on github.com; name another as host/owner/repo#7 or by its address.",
  );
  await expect(
    at.watch.watchPull("ada", PROJECT, "the green one", null, "agent"),
  ).rejects.toThrow(/names no pull request/);
  expect(
    (await at.watch.watchPull("ada", PROJECT, "#45", null, "agent")).number,
  ).toBe(45);
  expect(
    await at.watch.watchPull("ada", PROJECT, "orbit/web#3", null, "agent"),
  ).toEqual({ host: "github.com", owner: "orbit", name: "web", number: 3 });
  expect(
    await at.watch.watchPull(
      "ada",
      PROJECT,
      "https://ghe.corp.example/platform/infra/pull/9",
      null,
      "agent",
    ),
  ).toEqual({
    host: "ghe.corp.example",
    owner: "platform",
    name: "infra",
    number: 9,
  });
  await expect(
    at.watch.watchPull("eve", PROJECT, undefined, null, "agent"),
  ).rejects.toThrow(/no open pull request/);
});

it("refuses to watch a pull request already merged", async () => {
  const at = await madeBy(new Hub([{ number: 42, state: "MERGED" }]));
  await expect(
    at.watch.watchPull("ada", PROJECT, "orbit/api#42", null, "user"),
  ).rejects.toThrow(
    "#42 in orbit/api is merged, so there is nothing to watch.",
  );
});

it("reads a pull request it has not read before watching it, and refuses with what gh said when it is not there", async () => {
  const hub = new Hub([{ number: 42 }]);
  const at = await madeBy(hub);
  const before = at.gh.calls.length;
  hub.other = (call) => {
    if (call.args[0] !== "api") return undefined;
    const fields = fieldsOf(call.args);
    if (fields.get("name") === "gone") {
      return ok(
        JSON.stringify({
          data: { repository: null },
          errors: [
            {
              type: "NOT_FOUND",
              path: ["repository"],
              message:
                "Could not resolve to a Repository with the name 'orbit/gone'.",
            },
          ],
        }),
      );
    }
    if (numbersOf(call.args).includes(404)) {
      return ok(
        JSON.stringify({
          data: {
            viewer: { login: "ada" },
            rateLimit: { remaining: 4800, resetAt: "2026-11-20T11:00:00Z" },
            repository: { n0: null },
          },
          errors: [
            {
              type: "NOT_FOUND",
              path: ["repository", "n0"],
              message:
                "Could not resolve to a PullRequest with the number of 404.",
            },
          ],
        }),
      );
    }
    return undefined;
  };

  await expect(
    at.watch.watchPull("ada", PROJECT, "orbit/api#404", null, "agent"),
  ).rejects.toThrow(
    "Could not watch #404 in orbit/api: gh said Could not resolve to a PullRequest with the number of 404. Nothing is watched.",
  );
  await expect(
    at.watch.watchPull("ada", PROJECT, "orbit/gone#1", null, "agent"),
  ).rejects.toThrow(
    "Could not watch #1 in orbit/gone: gh said Could not resolve to a Repository with the name 'orbit/gone'. Nothing is watched. It was looked for on github.com; name another as host/owner/repo#1 or by its address.",
  );
  expect(at.gh.calls.length - before).toBe(2);
  expect(at.watch.watchOf("ada", "github.com/orbit/api#404")).toBe(false);
  expect(at.watch.watchOf("ada", "github.com/orbit/gone#1")).toBe(false);

  // One already read is not read again before the watch starts.
  const read = at.gh.calls.length;
  await at.watch.watchPull("ada", PROJECT, 42, null, "agent");
  expect(
    at.gh.calls.slice(read).filter((call) => call.args[0] === "api"),
  ).toHaveLength(0);
});

it("tells one notice at once when the pull request already needs action, and no row line for it", async () => {
  const hub = new Hub([
    {
      number: 42,
      checks: [{ name: "test", conclusion: "FAILURE" }],
      rollup: "FAILURE",
    },
  ]);
  const at = await madeBy(hub);
  await at.watch.watchPull("ada", PROJECT, 42, "Fix failing checks.", "user");
  await settle();
  expect(at.tells).toEqual([
    [
      "ada",
      [
        '#42 in orbit/api: a check failed on the latest push, "test" (1 of 1).',
        "Read it with gh pr checks 42 --repo orbit/api.",
        "Instructions given with this watch: Fix failing checks.",
      ].join("\n"),
    ],
  ]);
  at.watch.outcome("t1", "ada", "delivered");

  hub.pulls = [
    {
      number: 42,
      headRefOid: "d4e5f6",
      checks: [{ name: "lint", conclusion: "FAILURE" }],
      rollup: "FAILURE",
    },
  ];
  await at.clock.move(GAP_MS);
  await at.watch.refresh();
  expect(at.notes).toEqual([]);
  expect(at.tells[1]?.[1].split("\n")[0]).toBe(
    '#42 in orbit/api: a check failed on the latest push, "lint" (1 of 1).',
  );
});

it("tells a review, comments and a conflict, repeating the instructions, and ends on the merge with the tick", async () => {
  const hub = new Hub([{ number: 42, checks: [{ name: "test" }] }]);
  const at = await madeBy(hub);
  await at.watch.watchPull("ada", PROJECT, 42, "Fix what is asked.", "user");
  await settle();

  hub.pulls = [
    {
      number: 42,
      checks: [{ name: "test" }],
      reviewDecision: "CHANGES_REQUESTED",
      reviews: [
        {
          login: "mlind",
          name: "Maria Lind",
          state: "CHANGES_REQUESTED",
          submittedAt: "2026-11-20T10:40:00Z",
          comments: 2,
        },
      ],
      comments: [
        { login: "ci", bot: true, createdAt: "2026-11-20T10:41:00Z" },
        { login: "ada", createdAt: "2026-11-20T10:42:00Z" },
      ],
      mergeable: "CONFLICTING",
      baseRefOid: "9c1e07a5ff",
    },
  ];
  await at.watch.refresh();
  expect(at.tells.map(([, text]) => text)).toEqual([
    [
      "#42 in orbit/api: it conflicts with main now, after main moved to 9c1e07a, mlind requested changes, with 2 comments, and 1 new comment, from a bot.",
      "Read it with gh pr view 42 --repo orbit/api --comments.",
      "Instructions given with this watch: Fix what is asked.",
    ].join("\n"),
  ]);
  expect(at.marks.at(-1)).toEqual(["ada", null]);
  at.watch.outcome("t1", "ada", "delivered");

  hub.pulls = [
    {
      number: 42,
      state: "MERGED",
      mergedAt: "2026-11-20T10:45:00Z",
      mergedBy: { login: "ada" },
    },
  ];
  await at.clock.move(GAP_MS);
  await at.watch.refresh();
  expect(at.tells.at(-1)?.[1]).toBe(
    "#42 in orbit/api was merged into main by you. The watch on it has ended.",
  );
  at.watch.outcome("t2", "ada", "delivered");
  expect(at.marks.at(-1)).toEqual(["ada", null]);
  expect(at.watch.viewOf("ada").lines[0]?.watch).toBeNull();
  expect(at.notes).toEqual([]);
});

it("stops a watch the user stops on the row, or the agent with stop", async () => {
  const hub = new Hub([{ number: 42 }]);
  const at = await madeBy(hub);
  await at.watch.watchPull("ada", PROJECT, 42, null, "user");
  expect(at.watch.watchOf("ada", KEY)).toBe(true);
  at.watch.unwatch("ada", KEY);
  expect(at.watch.watchOf("ada", KEY)).toBe(false);
  expect(() => at.watch.unwatch("ada", KEY)).toThrow(/not watched/);
  expect(at.marks.at(-1)?.[1]).toMatchObject({ count: 1 });

  await at.watch.watchPull("ada", PROJECT, 42, null, "agent");
  expect(at.watch.unwatchPull("ada", undefined).number).toBe(42);
  expect(() => at.watch.unwatchPull("ada", undefined)).toThrow(
    "This session watches no pull request.",
  );

  hub.pulls = [
    {
      number: 42,
      checks: [{ name: "test", conclusion: "FAILURE" }],
      rollup: "FAILURE",
    },
  ];
  await at.watch.refresh();
  expect(at.tells).toEqual([]);
});

it("reads a watched pull request every minute without backing off, and every 30 seconds for a while after a push", async () => {
  const hub = new Hub([
    {
      number: 42,
      checks: [{ name: "test", status: "IN_PROGRESS", conclusion: null }],
    },
  ]);
  const at = await madeBy(hub);
  await at.watch.watchPull("ada", PROJECT, 42, null, "agent");
  await settle();
  for (let n = 0; n < 6; n++) {
    expect(at.clock.next).toBe(at.clock.now() + WATCHED_MS);
    await at.clock.move(WATCHED_MS);
  }

  hub.pulls = [
    {
      number: 42,
      headRefOid: "d4e5f6",
      checks: [{ name: "test", status: "IN_PROGRESS", conclusion: null }],
    },
  ];
  await at.clock.move(WATCHED_MS);
  const pushed = at.clock.now();
  while (at.clock.now() - pushed < PUSHED_FOR_MS) {
    expect(at.clock.next).toBe(at.clock.now() + PUSHED_MS);
    await at.clock.move(PUSHED_MS);
  }
  expect(at.clock.next).toBe(at.clock.now() + WATCHED_MS);
});

it("reads and tells a watched pull request of a session that is not running, and tells it what came while the plugin was away", async () => {
  const hub = new Hub([{ number: 42, checks: [{ name: "test" }] }]);
  const first = await madeBy(hub);
  await first.watch.watchPull(
    "ada",
    PROJECT,
    42,
    "Fix failing checks.",
    "user",
  );
  await settle();
  first.watch.ended("ada");
  first.watch.stop();
  await first.watch.written();

  hub.pulls = [
    {
      number: 42,
      headRefOid: "d4e5f6",
      checks: [{ name: "test", conclusion: "FAILURE" }],
      rollup: "FAILURE",
    },
  ];
  const clock = new FakeClock();
  const tells: [string, string][] = [];
  const watches = new Watches(clock, join(first.dir, "watches.json"));
  const watch = new Watch({
    gh: fakeGh(hub.script),
    remotes: async () => "",
    store: new Store(first.path),
    clock,
    watches,
    out: {
      fold: () => {},
      mark: () => {},
      notify: () => {},
      tell: (id, text) => {
        tells.push([id, text]);
        return "t1";
      },
    },
  });
  open.push(watch);
  await watch.start();
  await clock.move(SETTLE_MS);
  watch.ready();
  expect(tells).toEqual([
    [
      "ada",
      [
        '#42 in orbit/api: a check failed on the latest push, "test" (1 of 1).',
        "Read it with gh pr checks 42 --repo orbit/api.",
        "Instructions given with this watch: Fix failing checks.",
      ].join("\n"),
    ],
  ]);
  expect(clock.next).toBe(clock.now() + WATCHED_MS);
  watch.stop();
});

const INFRA = { number: 9, repo: GHE };
const AT_GHE = "remote.origin.url git@ghe.corp.example:platform/infra.git\n";

/** The hosts a watch's reads asked, in order. */
const asked = (at: ReturnType<typeof watching>) =>
  at.reads().map((call) => call.where.host);

/** A watch of "ada"'s session, which has made no pull request. */
async function fresh(hub: Hub, listing: string) {
  const at = watching(hub, listing);
  await tell(at, session({ id: "ada" }));
  return at;
}

const watchIt = (at: ReturnType<typeof watching>, pr: unknown) =>
  at.watch.watchPull("ada", PROJECT, pr, null, "agent");

it("takes a short form to be on the host of the session's pull requests in that repository before its checkout's", async () => {
  const hub = new Hub([INFRA, { number: 10, repo: GHE }]);
  const at = await fresh(hub, "remote.origin.url git@github.com:orbit/api.git");
  await at.watch.heard(
    created("ada", "https://ghe.corp.example/platform/infra/pull/9"),
  );

  expect(await watchIt(at, "platform/infra#10")).toMatchObject({
    host: GHE.host,
  });
});

it("takes a short form to be on the host of the session's checkout, reading its remotes when they are not read yet", async () => {
  const at = await fresh(new Hub([INFRA]), AT_GHE);
  expect(at.looked).toEqual([]);

  expect(await watchIt(at, "platform/infra#9")).toEqual({
    ...GHE,
    number: 9,
  });
  expect(at.looked).toEqual([PROJECT]);
  expect(at.gh.calls.filter((call) => call.args[0] === "auth")).toEqual([]);
});

it("says git could not read the checkout rather than choosing a host or finding no number, and reads again once it can", async () => {
  const hub = new Hub([INFRA]);
  const at = watching(hub, AT_GHE);
  at.broken = "git gave no answer within 10 seconds";
  await tell(at, session({ id: "ada" }));

  for (const [pr, tag] of [
    ["platform/infra#9", "platform/infra#9"],
    [9, "#9"],
  ] as const) {
    await expect(watchIt(at, pr)).rejects.toThrow(
      `Could not watch ${tag}: could not read the git remotes in ${PROJECT}: git gave no answer within 10 seconds. Nothing is watched. Try again, or name it as host/owner/repo#9 or by its address.`,
    );
  }
  expect(at.reads()).toEqual([]);

  at.broken = null;
  expect(await watchIt(at, 9)).toEqual({ ...GHE, number: 9 });
});

it("says on a made worktree's fold that git could not read its remotes, until it can", async () => {
  const at = watching(new Hub(), AT_GHE);
  at.broken = "git said fatal: bad config line 1";
  await tell(at, session({ id: "ada", worktree: true, branch: "retry" }));

  expect(at.detail("ada")).toBe(
    `Could not read the git remotes in ${PROJECT}: git said fatal: bad config line 1.`,
  );
  expect(at.clock.next).not.toBeNull();

  at.broken = null;
  await at.watch.refresh();
  expect(at.detail("ada")).toBeNull();
});

it("takes a plain number the session does not have to be in its checkout's repository, the base one of a fork", async () => {
  const at = await fresh(
    new Hub([INFRA]),
    "remote.origin.url git@ghe.corp.example:ada/infra.git\nremote.upstream.url git@ghe.corp.example:platform/infra.git\n",
  );

  expect(await watchIt(at, "#9")).toEqual({ ...GHE, number: 9 });
});

it("takes a short form in a folder with no checkout to be on the only host gh is signed in to", async () => {
  const hub = new Hub([INFRA]);
  hub.hosts = [GHE.host];
  const at = await fresh(hub, "");

  expect(await watchIt(at, "platform/infra#9")).toMatchObject({
    host: GHE.host,
  });
  await expect(watchIt(at, 7)).rejects.toThrow(
    "This session has no #7, and its folder names no repository. Name it as owner/repo#7, host/owner/repo#7 or by its address.",
  );
});

it("takes a short form to be on github.com when neither the checkout nor gh's one host says", async () => {
  const hub = new Hub([{ number: 42 }]);
  hub.hosts = ["github.com", GHE.host];
  const at = await fresh(hub, "");

  expect(await watchIt(at, "orbit/api#42")).toMatchObject({
    host: "github.com",
  });
});

it("refuses naming the host it looked on, and tries no other one gh is signed in to", async () => {
  const hub = new Hub([{ number: 42 }]);
  hub.hosts = ["github.com", GHE.host];
  const at = await fresh(hub, AT_GHE);

  await expect(watchIt(at, "orbit/api#42")).rejects.toThrow(
    "Could not watch #42 in ghe.corp.example/orbit/api: ghe.corp.example has no such pull request. Nothing is watched. It was looked for on ghe.corp.example; name another as host/owner/repo#42 or by its address.",
  );
  expect(asked(at)).toEqual([GHE.host]);
  expect(await watchIt(at, "github.com/orbit/api#42")).toMatchObject({
    host: "github.com",
  });
});

it("stops a watch by a short form on whatever host is watched", async () => {
  const at = await fresh(new Hub([INFRA]), "");
  await watchIt(at, "ghe.corp.example/platform/infra#9");

  expect(at.watch.unwatchPull("ada", "platform/infra#9")).toMatchObject({
    host: GHE.host,
  });
});

it("puts no mark on a session that watches, but the failed tally of an open pull request it does not watch, with a label that does not speak of the watch", async () => {
  const at = await madeBy(
    new Hub([
      { number: 42, checks: [{ name: "test" }] },
      { number: 43, checks: [{ name: "lint", conclusion: "FAILURE" }] },
    ]),
  );
  await at.watch.heard(created("ada", "https://github.com/orbit/api/pull/43"));
  expect(at.marks.at(-1)?.[1]).toMatchObject({ state: "failed" });
  await at.watch.watchPull("ada", PROJECT, 42, null, "user");
  expect(at.marks.at(-1)).toEqual([
    "ada",
    { count: 1, state: "failed", label: "1 pull request, a failing check" },
  ]);
});

it("clears the mark already drawn when a watch begins, and draws it again when the watch stops", async () => {
  const at = await madeBy(
    new Hub([
      { number: 42, checks: [{ name: "lint", conclusion: "FAILURE" }] },
    ]),
  );
  expect(at.marks.at(-1)?.[1]).toMatchObject({ count: 1, state: "failed" });
  await at.watch.watchPull("ada", PROJECT, 42, null, "user");
  expect(at.marks.at(-1)).toEqual(["ada", null]);
  at.watch.unwatch("ada", KEY);
  expect(at.marks.at(-1)?.[1]).toMatchObject({ count: 1, state: "failed" });
});

it("asks only watched numbers for queue history in the repository read, even when also read by branch", async () => {
  const at = await madeBy(new Hub([{ number: 42 }]));
  await tell(
    at,
    session({ id: "ada", worktree: true, branch: "retry-upload" }),
  );
  const query = () => fieldsOf(at.reads().at(-1)!.args).get("query")!;
  expect(query()).not.toContain("isInMergeQueue");
  await at.watch.watchPull("ada", PROJECT, 42, null, "agent");
  await settle();
  const n = at.reads().length;
  at.hub.other = () =>
    ok(
      answer({
        numbers: [
          queue([], {
            ...node({
              number: 42,
              checks: [{ name: "test" }, { name: "lint" }],
            }),
            isInMergeQueue: true,
            autoMergeRequest: { enabledAt: "2026-12-29T06:00:00Z" },
          }),
        ],
        branches: [[node({ number: 42 })]],
      }),
    );
  await at.clock.move(WATCHED_MS);
  expect(at.reads()).toHaveLength(n + 1);
  expect(at.tells[0]?.[1]).toContain(
    "all 2 checks passed. It is in the merge queue and has not merged yet.",
  );
  for (const field of [
    "isInMergeQueue",
    "autoMergeRequest",
    "REMOVED_FROM_MERGE_QUEUE_EVENT",
    "beforeCommit",
    "workflowRun",
    "databaseId",
    "since:",
  ])
    expect(query()).toContain(field);
  expect(query().split("fragment pull")[1]).not.toContain("removals");
});

it("retries an unsupported queue schema once and remembers the host", async () => {
  const hub = new Hub([INFRA]);
  const at = watching(hub, AT_GHE);
  at.watch.ready();
  let attempts = 0;
  hub.other = ({ args }) => {
    if (!fieldsOf(args).get("query")?.includes("isInMergeQueue")) return;
    attempts++;
    return {
      ...failed(
        "gh: Field 'isInMergeQueue' doesn't exist on type 'PullRequest'",
      ),
      stdout: JSON.stringify({
        errors: [
          {
            extensions: { code: "undefinedField" },
            message:
              "Field 'isInMergeQueue' doesn't exist on type 'PullRequest'",
          },
        ],
      }),
    };
  };
  await at.watch.watchPull(
    "ada",
    PROJECT,
    "ghe.corp.example/platform/infra#9",
    null,
    "agent",
  );
  await settle();
  hub.pulls = [{ ...INFRA, checks: [{ name: "test" }] }];
  await at.clock.move(WATCHED_MS);
  expect(attempts).toBe(1);
  expect(at.tells[0]?.[1]).toContain("its one check passed.\n");
});

it("ignores failed or incomplete queue reads, disappearing membership and the merge's own removal", async () => {
  const at = await madeBy(new Hub([{ number: 42 }]));
  let reply = ok(answer({ numbers: [queue([], { isInMergeQueue: true })] }));
  at.hub.other = () => reply;
  await at.watch.watchPull("ada", PROJECT, 42, null, "agent");
  await settle();
  const good = answer({ numbers: [queue([removed])] });
  for (const bad of [
    failed("offline"),
    { ...ok(good), code: 1 },
    ok(
      JSON.stringify({ ...JSON.parse(good), errors: [{ message: "partial" }] }),
    ),
    ...[
      queue(),
      queue([null]),
      queue([{ ...removed, id: null }]),
      queue([removed], { state: null }),
      queue([removed], { baseRefName: null }),
      queue([removed], { mergedBy: { login: "bot" } }),
      queue([removed], { autoMergeRequest: {} }),
      queue([{ ...removed, beforeCommit: undefined }]),
      queue([removed], { mergedAt: merged.createdAt }),
      queue([merged]),
    ].map((one) => ok(answer({ numbers: [one] }))),
  ]) {
    reply = bad;
    await at.clock.move(WATCHED_MS);
    expect(at.tells).toEqual([]);
  }
  reply = ok(good);
  await at.clock.move(WATCHED_MS);
  expect(at.tells[0]?.[1]).toContain("failed_checks");
  at.watch.outcome("t1", "ada", "delivered");
  reply = ok(
    answer({
      numbers: [
        queue([removed, merged], {
          state: "MERGED",
          mergedAt: merged.createdAt,
        }),
      ],
    }),
  );
  await at.clock.move(WATCHED_MS);
  expect(at.tells[1]?.[1]).toBe(
    "#42 in orbit/api was merged into main. The watch on it has ended.",
  );
});

it("prefers a merge already visible on the branch over a removal in the same read", async () => {
  const at = await madeBy(new Hub([{ number: 42 }]));
  await tell(
    at,
    session({ id: "ada", worktree: true, branch: "retry-upload" }),
  );
  await at.watch.watchPull("ada", PROJECT, 42, null, "agent");
  await settle();
  at.hub.other = () =>
    ok(
      answer({
        numbers: [queue([removed])],
        branches: [
          [node({ number: 42, state: "MERGED", mergedAt: merged.createdAt })],
        ],
      }),
    );
  await at.clock.move(WATCHED_MS);
  expect(at.tells).toEqual([
    [
      "ada",
      "#42 in orbit/api was merged into main. The watch on it has ended.",
    ],
  ]);
});

it("continues after a full page of removals sharing a timestamp, then keeps its place across empty reads", async () => {
  const at = await madeBy(new Hub([{ number: 42 }]));
  await at.watch.watchPull("ada", PROJECT, 42, null, "agent");
  await settle();
  const nodes = Array.from({ length: 5 }, (_, i) => ({
    ...removed,
    id: String(i),
  }));
  const page = queue([], {
    removals: { nodes, pageInfo: { endCursor: "page-one" } },
  });
  at.hub.other = () => ok(answer({ numbers: [page] }));
  await at.clock.move(WATCHED_MS);
  at.watch.outcome("t1", "ada", "delivered");
  at.hub.other = () => ok(answer({ numbers: [queue()] }));
  for (let i = 0; i < 2; i++) {
    await at.clock.move(WATCHED_MS);
    const fields = fieldsOf(at.reads().at(-1)!.args);
    expect(fields.get("query")).toContain("after: $q0");
    expect(fields.get("q0")).toBe("page-one");
  }
  expect(at.tells).toHaveLength(1);
});
