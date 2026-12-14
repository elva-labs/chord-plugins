/**
 * How a pull request stands, in words and in one of four states, worked
 * out from what was read and from nothing else. The state is the worst of
 * its checks and its reviews: a failing check or changes asked for is
 * failed, a review still to come is waiting, a check still running is
 * busy, and the rest is ok.
 */

import type { Pull } from "./pulls.js";

/** How something stands, worst last. */
export type State = "ok" | "busy" | "waiting" | "failed";

const ORDER: State[] = ["ok", "busy", "waiting", "failed"];

/** The worst of some states, or null when there are none. */
export function worst(states: (State | null)[]): State | null {
  let found: State | null = null;
  for (const state of states) {
    if (state === null) continue;
    if (found === null || ORDER.indexOf(state) > ORDER.indexOf(found)) {
      found = state;
    }
  }
  return found;
}

/** A pull request's checks, counted. */
export interface Checks {
  failed: string[];
  passed: number;
  running: number;
  skipped: number;
  state: State | null;
}

/** How the checks stand: failed when one failed, busy while one runs,
    ok when all are done, and null when there are none. */
export function checksOf(pull: Pick<Pull, "checks">): Checks {
  const failed: string[] = [];
  let passed = 0;
  let running = 0;
  let skipped = 0;
  for (const check of pull.checks) {
    if (check.bucket === "fail") failed.push(check.name);
    else if (check.bucket === "pass") passed++;
    else if (check.bucket === "pending") running++;
    else skipped++;
  }
  const state: State | null =
    failed.length > 0
      ? "failed"
      : running > 0
        ? "busy"
        : passed + skipped > 0
          ? "ok"
          : null;
  return { failed, passed, running, skipped, state };
}

/** Where the reviews stand. */
export interface Reviews {
  kind: "approved" | "changes" | "asked" | "none";
  /** Who approved, asked for changes, or was asked. */
  who: string[];
  state: State | null;
}

/** How the reviews stand: changes asked for, approved, a review still to
    come, or nothing asked of anyone. */
export function reviewsOf(pull: Pull): Reviews {
  const by = (state: string): string[] =>
    pull.reviews.filter((review) => review.state === state).map((r) => r.login);
  const changes = by("CHANGES_REQUESTED");
  if (pull.decision === "CHANGES_REQUESTED" || changes.length > 0) {
    return { kind: "changes", who: changes, state: "failed" };
  }
  if (pull.asked.length > 0 || pull.decision === "REVIEW_REQUIRED") {
    return { kind: "asked", who: pull.asked, state: "waiting" };
  }
  const approved = by("APPROVED");
  if (pull.decision === "APPROVED" || approved.length > 0) {
    return { kind: "approved", who: approved, state: "ok" };
  }
  return { kind: "none", who: [], state: null };
}

/** A pull request's state: the worst of its checks and its reviews while
    it is open, ok once merged, and none once closed. */
export function stateOf(pull: Pull): State | null {
  if (pull.state === "MERGED") return "ok";
  if (pull.state === "CLOSED") return null;
  return worst([checksOf(pull).state, reviewsOf(pull).state]) ?? "ok";
}

/** Whether it can be merged as it is, conflicts and branch rules
    included. */
export function readyToMerge(pull: Pull): boolean {
  return (
    pull.state === "OPEN" &&
    !pull.draft &&
    pull.mergeable === "MERGEABLE" &&
    (pull.mergeState === "CLEAN" ||
      pull.mergeState === "HAS_HOOKS" ||
      pull.mergeState === "UNSTABLE")
  );
}

/** What a pull request is waiting on, in a few words. */
export function summaryOf(pull: Pull): string {
  if (pull.state === "MERGED") return "merged";
  if (pull.state === "CLOSED") return "closed";
  const checks = checksOf(pull);
  const reviews = reviewsOf(pull);
  if (checks.failed.length > 0) {
    return checks.failed.length === 1
      ? "a check failed"
      : `${checks.failed.length} checks failed`;
  }
  if (reviews.kind === "changes") return "changes requested";
  if (pull.mergeable === "CONFLICTING") return "conflicts";
  if (pull.draft) return "draft";
  if (checks.running > 0) return "checks running";
  if (reviews.kind === "asked") return "waiting on review";
  if (readyToMerge(pull)) return "ready to merge";
  if (pull.mergeState === "BEHIND") return `behind ${pull.base}`;
  if (pull.mergeState === "BLOCKED") return "blocked";
  return "open";
}

/** The mark of a session's open pull requests: how many, the worst of
    their states, and a few words on why. */
export interface Tally {
  count: number;
  state: State;
  label: string;
}

/** The tally of some pull requests, counting only the open ones, or null
    when none is open. */
export function tallyOf(pulls: Pull[]): Tally | null {
  const open = pulls.filter((pull) => pull.state === "OPEN");
  if (open.length === 0) return null;
  const state = worst(open.map(stateOf)) ?? "ok";
  const why =
    state === "failed"
      ? open.some((pull) => checksOf(pull).state === "failed")
        ? "a failing check"
        : "changes requested"
      : state === "waiting"
        ? "waiting on review"
        : state === "busy"
          ? "checks running"
          : "all well";
  const noun = open.length === 1 ? "pull request" : "pull requests";
  return { count: open.length, state, label: `${open.length} ${noun}, ${why}` };
}

/** The mark of a watched pull request, or of a watch that just ended: an
    eye while it is watched, a word for how it stands, the state that
    tints it, and the long form hovering it says. Only the mark of a watch
    that ended is drawn with its word and state; the eye of a watch is
    drawn bare, and the word and state order the session's watches. */
export interface Eye {
  icon: "watch" | "merged" | "closed";
  word: string;
  state: State | null;
  label: string;
  /** How it stands, in the words the label gives after the number. */
  long?: string;
  number?: number;
  /** The tally of the session's open pull requests it does not watch,
      while the eye is a watch's. */
  unwatched?: Tally | null;
}

/** How a watched open pull request stands, the worst first: a failed
    check, changes requested, a conflict, checks running, a review asked,
    ready to merge. */
export function eyeOf(pull: Pull): Eye {
  const checks = checksOf(pull);
  const reviews = reviewsOf(pull);
  const eye = (word: string, state: State | null, long = word): Eye => ({
    icon: "watch",
    word,
    state,
    label: `Watching #${pull.number}: ${long}`,
    long,
    number: pull.number,
  });
  if (checks.failed.length > 0) {
    const [one, ...rest] = checks.failed;
    const named = rest.length === 0 ? one : `${one} and ${rest.length} more`;
    return eye("check failed", "failed", `a check failed, ${named}`);
  }
  if (reviews.kind === "changes") {
    return eye("changes asked", "failed", "changes requested");
  }
  if (pull.mergeable === "CONFLICTING") {
    return eye("conflicts", "failed", `conflicts with ${pull.base}`);
  }
  if (checks.running > 0) return eye("checks running", "busy");
  if (reviews.kind === "asked") return eye("review asked", "waiting");
  if (readyToMerge(pull)) return eye("ready to merge", "ok");
  if (pull.draft) return eye("draft", null);
  return eye("watching", "ok", summaryOf(pull));
}

/** The worst of a session's watched pull requests' marks, the first of
    them on a tie, or null for none. */
export function worstEye(eyes: Eye[]): Eye | null {
  let found: Eye | null = null;
  for (const eye of eyes) {
    if (found === null) found = eye;
    else if (
      ORDER.indexOf(eye.state ?? "ok") > ORDER.indexOf(found.state ?? "ok")
    ) {
      found = eye;
    }
  }
  return found;
}

/** The mark of a session's watches: the worst of them, with a label that
    names each, or counts them past three, and the tally of the open pull
    requests it does not watch. Null for no watch. */
export function watchOf(eyes: Eye[], unwatched: Tally | null): Eye | null {
  const worst = worstEye(eyes);
  if (worst === null) return null;
  const named = (eye: Eye): string => `#${eye.number}: ${eye.long}`;
  const label =
    eyes.length === 1
      ? worst.label
      : eyes.length <= 3
        ? `Watching ${eyes.map(named).join("; ")}`
        : `Watching ${eyes.length} pull requests, the worst ${named(worst)}`;
  return { ...worst, label, unwatched };
}

/** The mark of a watch that ended a moment ago. */
export function endEyeOf(end: {
  number: number;
  kind: "merged" | "closed";
  base: string;
}): Eye {
  return end.kind === "merged"
    ? {
        icon: "merged",
        word: "merged",
        state: "ok",
        label:
          end.base === ""
            ? `#${end.number} merged`
            : `#${end.number} merged into ${end.base}`,
      }
    : {
        icon: "closed",
        word: "closed",
        state: null,
        label: `#${end.number} closed`,
      };
}
