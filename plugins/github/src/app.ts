/**
 * The app's shapes, and the only module that knows them: a session and a
 * heard command as the app tells them, and the fold, its rows and facts,
 * the mark and the actions as the app draws them. Everything else in the
 * plugin works on its own types and comes here to be told or drawn.
 */

import type {
  Action,
  CommandEvent,
  Fact,
  Mark,
  Row,
  SessionEvent,
} from "@elva-labs/workbench-plugin";
import type { Need, Trouble } from "./gh.js";
import type { Session } from "./mapping.js";
import type { Pull } from "./pulls.js";
import type { Asked } from "./requests.js";
import {
  checksOf,
  readyToMerge,
  reviewsOf,
  stateOf,
  summaryOf,
  type Tally,
} from "./standing.js";
import type { By } from "./watches.js";

/** The fold's id and title. */
export const SECTION = "pulls";
export const TITLE = "Pull requests";

/** The group inside the fold for the pull requests of the sessions a
    session started. */
export const STARTED = "started";
export const STARTED_TITLE = "From sessions it started";

/** The actions, by id. */
export const OPEN = "open";
export const MERGE = "merge";
export const REFRESH = "refresh";
export const VIEW = "view";
export const GUIDE = "guide";
export const WATCH = "watch";
export const UNWATCH = "unwatch";

/** The field the Watch action asks for the instructions in. */
export const INSTRUCTIONS = "instructions";

/** The longest help line an action's dialog says. */
const HELP_MAX = 200;

/** Where gh is installed from, and the row ids of what it needs. */
export const GUIDE_URL = "https://cli.github.com";
const GH_ROW = "need:gh";
const SIGN_ROW = "need:sign-in";

/** A session as the app tells it, whether it ended and the ref the plugin
    started it with, or null for one without an id. An app that says
    nothing of a folder or a worktree gives the project's folder and no
    worktree, and one that says nothing of a name gives none. */
export function sessionOf(
  event: SessionEvent,
): { session: Session; ended: boolean; ref: string | null } | null {
  if (typeof event.id !== "string" || event.id === "") return null;
  const worktree = event.worktree === true;
  return {
    ended: event.event === "ended",
    ref: filled(event.ref),
    session: {
      id: event.id,
      project: event.project,
      cwd: filled(event.cwd) ?? event.project,
      worktree,
      branch: worktree ? filled(event.branch) : null,
      startedBy: filled(event.startedBy),
      name: filled(event.name),
      continues: filled(event.continues),
    },
  };
}

function filled(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/** A command a session ran, as the plugin reads it. */
export interface Heard {
  project: string;
  session: string;
  cwd: string;
  /** The words of the command that matched, as the app gives them. */
  command: string;
  ok: boolean;
  /** What it printed, or null when the app held it back. */
  output: string | null;
}

/** A heard command as the app tells it. Output the app held back, because
    the command shared a line with others that print, reads as none. */
export function heardOf(event: CommandEvent): Heard {
  const withheld = event.withheld === true;
  return {
    project: event.project,
    session: event.session,
    cwd: event.cwd !== "" ? event.cwd : event.project,
    command: event.command,
    ok: event.ok,
    output: withheld || typeof event.output !== "string" ? null : event.output,
  };
}

/** A session's watch on a pull request, as its row shows it. */
export interface Watching {
  since: number;
  by: By;
  instructions: string | null;
}

/** A pull request as a session's fold shows it. */
export interface Line {
  pull: Pull;
  /** How it would be merged, when the user may merge it as it is. */
  merge: "merge" | "squash" | "rebase" | null;
  /** The session's watch on it, while there is one. */
  watch?: Watching | null;
}

/** The session that made a pull request a session started, as its row
    names it. */
export interface Maker {
  name: string | null;
  branch: string | null;
  /** Whether it is no longer running. */
  ended: boolean;
  /** How the session that started it is named, or null when that is the
      session whose fold it is. */
  through: string | null;
}

/** A pull request of a session this one started. */
export interface Started extends Line {
  by: Maker;
}

/** What a session's fold shows. */
export interface View {
  lines: Line[];
  /** The pull requests of the sessions it started, at any depth. */
  started?: Started[];
  trouble: Trouble | null;
  /** What gh lacks on this machine, shown on the project's own fold. */
  need: Need | null;
}

const ROW = "pr:";

/** A row's id for a pull request's key. */
export function rowId(key: string): string {
  return `${ROW}${key}`;
}

/** The key a row's id names, or null for a row that is not a pull
    request's. */
export function keyOfRow(id: string | undefined): string | null {
  return id?.startsWith(ROW) === true ? id.slice(ROW.length) : null;
}

const ASKS = "asks";
const REVIEW = "review:";

/** The line at the end of a session's fold for the reviews asked of the
    user, or none when there are none. */
export function askRows(asks: Asked[]): Row[] {
  if (asks.length === 0) return [];
  const who = [...new Set(asks.map((ask) => ask.author))];
  return [
    {
      id: ASKS,
      label: `${asks.length} ${asks.length === 1 ? "review" : "reviews"} asked of you`,
      detail: people(who),
      state: "waiting",
      actions: [{ id: VIEW, label: "View" }],
      default: VIEW,
    },
  ];
}

/** The rows of the pull requests a review session reviews. */
export function reviewRows(asks: Asked[]): Row[] {
  return asks.map((ask) => ({
    id: `${REVIEW}${ask.key}`,
    label: `#${ask.number} ${ask.title}`,
    detail: `${ask.owner}/${ask.name} · by ${ask.author}`,
    actions: [{ id: OPEN, label: "Open on GitHub" }],
    default: OPEN,
  }));
}

/** The key a review row's id names, or null for a row that is not one. */
export function keyOfReviewRow(id: string | undefined): string | null {
  return id?.startsWith(REVIEW) === true ? id.slice(REVIEW.length) : null;
}

/** The fold's rows. */
export function rowsOf(view: View, platform = process.platform): Row[] {
  if (view.need !== null) return needRows(view.need, platform);
  const withRepo = spansRepos(view);
  return view.lines.map((line) => rowOf(line, withRepo));
}

/** The rows of the group for the pull requests of the sessions it
    started. */
export function startedRowsOf(view: View): Row[] {
  if (view.need !== null) return [];
  const withRepo = spansRepos(view);
  return (view.started ?? []).map((line) => rowOf(line, withRepo, line.by));
}

/** Whether the fold's pull requests are in more than one repository. */
function spansRepos(view: View): boolean {
  const repos = new Set(
    [...view.lines, ...(view.started ?? [])].map(
      (line) => `${line.pull.host}/${line.pull.owner}/${line.pull.name}`,
    ),
  );
  return repos.size > 1;
}

/** How a session that made a pull request is named: by its name, else
    its branch. */
export function makerName(maker: Pick<Maker, "name" | "branch">): string {
  return maker.name ?? maker.branch ?? "A started session";
}

/** What a row of a started session's pull request says first: who made
    it, and who started that one when it is not this session. */
function makerFact(maker: Maker): Fact {
  const who = makerName(maker);
  if (maker.through === null) {
    return {
      label: "Made by",
      text: maker.ended
        ? `${who}, which this session started and which has ended`
        : `${who}, which this session started`,
    };
  }
  return {
    label: "Made by",
    text: maker.ended
      ? `${who}, started by ${maker.through}, which has ended`
      : `${who}, started by ${maker.through}`,
  };
}

/** How gh is installed on a platform, as a command to run, or null where
    it depends on the system. */
export function installOf(platform: string): string | null {
  if (platform === "darwin") return "brew install gh";
  if (platform === "win32") return "winget install --id GitHub.cli";
  return null;
}

/** The rows that say what gh needs: the install while it is missing, and
    the sign-in, which waits on the install. */
function needRows(need: Need, platform: string): Row[] {
  const signIn: Fact = { label: "Run", text: "gh auth login" };
  if (need === "signed-out") {
    return [
      {
        id: SIGN_ROW,
        label: "Signed in to GitHub",
        detail: "Not signed in",
        state: "waiting",
        facts: [signIn],
      },
    ];
  }
  const command = installOf(platform);
  return [
    {
      id: GH_ROW,
      label: "GitHub CLI",
      detail: "Not found",
      state: "waiting",
      actions: [{ id: GUIDE, label: "Install guide" }],
      default: GUIDE,
      facts: [
        command === null
          ? { label: "Install", text: "see the install guide" }
          : { label: "Install", text: command },
        { label: "Guide", text: "cli.github.com" },
      ],
    },
    {
      id: SIGN_ROW,
      label: "Signed in to GitHub",
      detail: "After the install",
      facts: [signIn],
    },
  ];
}

/** One pull request's row, led by the session that made it when that is
    a session this one started. */
export function rowOf(
  line: Line,
  withRepo: boolean,
  maker: Maker | null = null,
): Row {
  const { pull } = line;
  const watch = line.watch ?? null;
  const who = maker === null ? null : makerName(maker);
  const parts = [
    ...(maker === null ? [] : [maker.ended ? `${who}, ended` : who]),
    ...(withRepo ? [pull.name] : []),
    ...(who === pull.head ? [] : [pull.head]),
    ...(watch === null ? [] : ["watching"]),
    summaryOf(pull),
  ];
  const state = stateOf(pull);
  const actions: Action[] = [{ id: OPEN, label: "Open on GitHub" }];
  if (line.merge !== null) actions.push(mergeOf(pull, line.merge));
  if (watch !== null) actions.push({ id: UNWATCH, label: "Stop watching" });
  else if (pull.state === "OPEN") actions.push(watchOf(pull));
  return {
    id: rowId(pull.key),
    label: `#${pull.number} ${pull.title}`,
    detail: parts.join(" · "),
    ...(state === null ? {} : { state }),
    actions,
    default: OPEN,
    facts: [
      ...(maker === null ? [] : [makerFact(maker)]),
      ...watchFacts(watch, state),
      ...factsOf(pull),
    ].slice(0, 8),
  };
}

/** The Watch action, which asks for the instructions to keep with the
    watch. */
function watchOf(pull: Pull): Action {
  const help = (base: string): string =>
    `This session is told in its conversation when checks finish, a review or comment comes, it conflicts with ${base}, or it is merged or closed. The watch ends when it is merged or closed.`;
  const long = help(pull.base);
  return {
    id: WATCH,
    label: "Watch",
    title: `Watch #${pull.number}`,
    run: "Watch",
    help: [...long].length <= HELP_MAX ? long : help("its base"),
    input: [
      {
        id: INSTRUCTIONS,
        label: "Instructions sent with each notice (optional)",
        kind: "text",
        placeholder: "Leave empty to be told only",
      },
    ],
  };
}

/** What a watched row says first: since when it is watched and until
    what, and the instructions kept with it. */
function watchFacts(watch: Watching | null, state: Fact["state"]): Fact[] {
  if (watch === null) return [];
  const since = `since ${timeOf(watch.since)}`;
  const facts: Fact[] = [
    {
      label: "Watching",
      text:
        watch.by === "agent"
          ? `${since}, started by the agent`
          : `${since}, until it is merged or closed`,
      state: state ?? null,
    },
  ];
  if (watch.instructions !== null) {
    facts.push({ label: "Instructions", text: watch.instructions });
  }
  return facts;
}

/** The instructions the Watch action was given, or null for none. */
export function instructionsOf(input: Record<string, string>): string | null {
  const said = input[INSTRUCTIONS]?.trim() ?? "";
  return said === "" ? null : said;
}

const METHOD = {
  merge: "with a merge commit",
  squash: "squashed",
  rebase: "rebased",
} as const;

function mergeOf(pull: Pull, method: keyof typeof METHOD): Action {
  return {
    id: MERGE,
    label: "Merge",
    input: [
      {
        id: "sure",
        label: `Merge #${pull.number} into ${pull.base}, ${METHOD[method]}?`,
        kind: "choice",
        options: [
          { id: "no", label: "No" },
          { id: "yes", label: "Yes, merge it" },
        ],
      },
    ],
  };
}

/** Whether the user said yes when asked. */
export function confirmed(input: Record<string, string>): boolean {
  return input.sure === "yes";
}

/** What a row says of its checks, reviews, conflicts and draft. */
export function factsOf(pull: Pull): Fact[] {
  const facts: Fact[] = [];
  if (pull.state === "MERGED") {
    facts.push({ label: "Merged", text: `into ${pull.base}`, state: "ok" });
  } else if (pull.state === "CLOSED") {
    facts.push({ label: "Closed", text: "without merging" });
  }

  const checks = checksOf(pull);
  const counts = (parts: [number, string][]): string =>
    parts
      .filter(([n]) => n > 0)
      .map(([n, word]) => `${n} ${word}`)
      .join(", ");
  if (checks.failed.length > 0) {
    const others = counts([
      [checks.passed, "passed"],
      [checks.running, "running"],
    ]);
    facts.push({
      label: names(checks.failed),
      text: others === "" ? "failed" : `failed · ${others}`,
      state: "failed",
    });
  } else if (checks.running > 0) {
    facts.push({
      label: `${checks.running} ${checks.running === 1 ? "check" : "checks"} running`,
      text: counts([[checks.passed, "passed"]]) || null,
      state: "busy",
    });
  } else if (checks.passed > 0) {
    facts.push({
      label: `${checks.passed} ${checks.passed === 1 ? "check" : "checks"} passed`,
      text: checks.skipped > 0 ? `${checks.skipped} skipped` : null,
      state: "ok",
    });
  } else if (checks.skipped > 0) {
    facts.push({ label: `${checks.skipped} checks skipped`, state: "ok" });
  }

  const reviews = reviewsOf(pull);
  if (reviews.kind === "changes") {
    facts.push({
      label: "Changes requested",
      text: reviews.who.length > 0 ? `by ${people(reviews.who)}` : null,
      state: "failed",
    });
  } else if (reviews.kind === "asked") {
    facts.push(
      reviews.who.length > 0
        ? {
            label: "Review asked",
            text: `of ${people(reviews.who)}`,
            state: "waiting",
          }
        : { label: "Review required", state: "waiting" },
    );
  } else if (reviews.kind === "approved") {
    facts.push({
      label: "Approved",
      text: reviews.who.length > 0 ? `by ${people(reviews.who)}` : null,
      state: "ok",
    });
  }

  if (pull.state !== "OPEN") return facts;
  if (pull.mergeable === "CONFLICTING") {
    facts.push({
      label: "Conflicts",
      text: `with ${pull.base}`,
      state: "failed",
    });
  } else if (pull.mergeable === "MERGEABLE") {
    facts.push({
      label: "No conflicts",
      text: readyToMerge(pull)
        ? "ready"
        : pull.mergeState === "BEHIND"
          ? `behind ${pull.base}`
          : pull.mergeState === "BLOCKED"
            ? "blocked by the branch's rules"
            : null,
      state: readyToMerge(pull) ? "ok" : null,
    });
  }
  if (pull.draft) facts.push({ label: "Draft" });
  return facts;
}

function names(failed: string[]): string {
  if (failed.length <= 2) return failed.join(", ");
  return `${failed.slice(0, 2).join(", ")} and ${failed.length - 2} more`;
}

function people(who: string[]): string {
  if (who.length <= 1) return who.join("");
  if (who.length <= 3) {
    return `${who.slice(0, -1).join(", ")} and ${who[who.length - 1]}`;
  }
  return `${who.slice(0, 2).join(", ")} and ${who.length - 2} more`;
}

/** The fold's header: Try again while something stands in the way, else
    Refresh, and nothing at all when the fold is empty. */
export function headerOf(view: View): Action[] {
  if (view.need !== null) return [{ id: REFRESH, label: "Check again" }];
  if (view.trouble !== null) return [{ id: REFRESH, label: "Try again" }];
  if (view.lines.length === 0 && (view.started ?? []).length === 0) return [];
  return [{ id: REFRESH, label: "Refresh" }];
}

/** The line beside the fold's title: what stands in the way and what to
    do about it, or nothing. */
export function detailOf(view: View): string | null {
  if (view.need === "missing") {
    return "Needs the GitHub CLI on this machine, signed in.";
  }
  if (view.need === "signed-out") return "Needs a sign-in to GitHub.";
  const trouble = view.trouble;
  if (trouble === null) return null;
  switch (trouble.kind) {
    case "unread":
      return `Could not read the git remotes in ${trouble.folder}: ${trouble.text}.`;
    case "missing":
      return "gh is not on the PATH. Install the GitHub CLI (cli.github.com), then Try again.";
    case "signed-out":
      return `Not signed in to ${trouble.host}. Run gh auth login --hostname ${trouble.host} in a terminal, then Try again.`;
    case "limited":
      return trouble.until === null
        ? `Rate limited on ${trouble.host}, trying again in a few minutes.`
        : `Rate limited on ${trouble.host} until ${timeOf(trouble.until)}.`;
    case "failed":
      return `gh failed on ${trouble.host}: ${trouble.text}`;
    case "gone":
      return `${trouble.host} cannot find ${trouble.repo}: it was deleted, or the account gh uses cannot see it. Try again once it can.`;
  }
}

/** A time of day, as hours and minutes on this machine's clock. */
export function timeOf(at: number): string {
  const date = new Date(at);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${two(date.getHours())}:${two(date.getMinutes())}`;
}

/** The mark on a session's row for the tally of its pull requests, or null
    to take it away. */
export function markOf(tally: Tally | null): Mark | null {
  if (tally === null) return null;
  return {
    icon: "pull-request",
    count: tally.count,
    state: tally.state,
    label: tally.label,
  };
}
