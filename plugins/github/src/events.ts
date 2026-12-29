/**
 * What happened to a watched pull request between two reads: its checks
 * settled, a review or comments came from someone other than the
 * signed-in user, it began to conflict with its base, it left the merge
 * queue, or it was merged or closed. Each event is told once.
 * Falling behind its base is never an event.
 */

import type { Pull, Queue, QueueRun } from "./pulls.js";
import { checksOf, reviewsOf } from "./standing.js";

/** What was last looked at of a watched pull request. */
export interface Looked {
  state: Pull["state"];
  /** The head whose checks last settled, and how. */
  settled: { head: string; result: "fail" | "pass" } | null;
  /** The reviews already looked at, as login and time. */
  reviews: string[];
  /** When the newest comment looked at was written. */
  comments: number;
  /** How many comments the conversation held then, or null when that was
      not kept. */
  commentCount: number | null;
  /** Whether it merged cleanly when GitHub last knew, and where its base
      was then. */
  mergeable: "MERGEABLE" | "CONFLICTING" | null;
  baseOid: string;
  /** Removals at the most recent second, where several ids can tie. */
  removed?: { at: number; ids: string[]; cursor?: string };
}

/** Something to tell of a watched pull request. */
export type Event =
  | { kind: "failed"; names: string[]; total: number }
  | { kind: "passed"; total: number; merge?: Queue["merge"] }
  | {
      kind: "removed";
      base: string;
      reason: string | null;
      run: QueueRun | null;
      again: boolean;
    }
  | {
      kind: "review";
      who: string;
      state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
      comments: number;
    }
  | { kind: "comments"; count: number; people: string[]; bots: number }
  | { kind: "conflict"; base: string; moved: string | null }
  | { kind: "merged"; base: string; by: string | null }
  | { kind: "closed"; by: string | null };

/** The kinds in the order a notice tells them. */
export const ORDER: Event["kind"][] = [
  "merged",
  "closed",
  "conflict",
  "failed",
  "passed",
  "review",
  "comments",
  "removed",
];

/** GitHub records queue removals even when the entire stay in the
    queue was between reads. Never infer one from membership alone. */
export function removalsSince(
  start: number,
  looked: Looked,
  pull: Pull,
  events: Event[],
): void {
  const queue = pull.queue;
  if (!queue || pull.state !== "OPEN") return;
  const firstSecond = Math.floor(start / 1000) * 1000;
  // An unreadable page can still have a cursor to the next page.
  if (!queue.removals.length && queue.endCursor) {
    looked.removed = {
      at: looked.removed?.at ?? firstSecond,
      ids: looked.removed?.ids ?? [],
      cursor: queue.endCursor,
    };
  }
  for (const { id, at, reason, run } of queue.removals) {
    const last = looked.removed;
    if (
      at < firstSecond ||
      (last && (at < last.at || (at === last.at && last.ids.includes(id))))
    )
      continue;
    looked.removed = {
      at,
      ids: last?.at === at ? [...last.ids, id] : [id],
      cursor: queue.endCursor,
    };
    events.push({
      kind: "removed",
      base: pull.base,
      reason,
      run,
      again: queue.merge === "queued",
    });
  }
}

const TOLD = new Set(["APPROVED", "CHANGES_REQUESTED", "COMMENTED"]);

/** How long a commit is named. */
const SHORT = 7;

/** How a pull request's head's checks settled, or null while any runs or
    when it has none that passed or failed. */
function settledOf(pull: Pull): Looked["settled"] {
  const checks = checksOf(pull);
  if (checks.failed.length > 0) {
    return checks.running === 0 ? { head: pull.headOid, result: "fail" } : null;
  }
  if (checks.running > 0 || checks.passed === 0) return null;
  return { head: pull.headOid, result: "pass" };
}

function reviewKey(review: Pull["reviews"][number]): string {
  return `${review.login}@${review.at}`;
}

function others<T extends { login: string }>(
  list: T[],
  viewer: string | null,
): T[] {
  return list.filter((one) => one.login !== viewer);
}

/** Who did something, as a notice says it: "you" for the signed-in
    user. */
function byOf(person: Pull["mergedBy"], viewer: string | null): string | null {
  if (person === null) return null;
  return person.login === viewer ? "you" : person.login;
}

/**
 * What a pull request is when a watch starts on it, taken as looked at,
 * and what about it already needs action: a failed check, changes
 * requested, a conflict with its base. A check that failed while others
 * run is taken as settled, so it is not told again when they finish.
 */
export function first(
  pull: Pull,
  viewer: string | null,
): { looked: Looked; events: Event[] } {
  const checks = checksOf(pull);
  const looked: Looked = {
    state: pull.state,
    settled:
      checks.failed.length > 0
        ? { head: pull.headOid, result: "fail" }
        : settledOf(pull),
    reviews: others(pull.reviews, viewer)
      .filter((review) => TOLD.has(review.state))
      .map(reviewKey),
    comments: Math.max(0, ...pull.comments.map((one) => one.at)),
    commentCount: pull.commentCount,
    mergeable: pull.mergeable === "UNKNOWN" ? null : pull.mergeable,
    baseOid: pull.baseOid,
  };
  const events: Event[] = [];
  if (pull.state !== "OPEN") return { looked, events };
  if (pull.mergeable === "CONFLICTING") {
    events.push({ kind: "conflict", base: pull.base, moved: null });
  }
  if (checks.failed.length > 0) {
    events.push({
      kind: "failed",
      names: checks.failed,
      total: pull.checks.length,
    });
  }
  if (reviewsOf(pull).kind === "changes") {
    for (const review of others(pull.reviews, viewer)) {
      if (review.state !== "CHANGES_REQUESTED") continue;
      events.push({
        kind: "review",
        who: review.login,
        state: "CHANGES_REQUESTED",
        comments: review.comments,
      });
    }
  }
  return { looked, events };
}

/** Takes in what a watched pull request is now, and answers with what to
    keep as looked at and what happened since. */
export function since(
  before: Looked,
  pull: Pull,
  viewer: string | null,
): { looked: Looked; events: Event[] } {
  const events: Event[] = [];
  const known = pull.mergeable === "UNKNOWN" ? null : pull.mergeable;
  const looked: Looked = {
    state: pull.state,
    settled: settledOf(pull) ?? before.settled,
    reviews: others(pull.reviews, viewer)
      .filter((review) => TOLD.has(review.state))
      .map(reviewKey),
    comments: Math.max(before.comments, ...pull.comments.map((one) => one.at)),
    commentCount: pull.commentCount,
    mergeable: known ?? before.mergeable,
    baseOid: known === null ? before.baseOid : pull.baseOid,
    removed: before.removed,
  };

  if (before.state === "OPEN" && pull.state === "MERGED") {
    events.push({
      kind: "merged",
      base: pull.base,
      by: byOf(pull.mergedBy, viewer),
    });
    return { looked, events };
  }
  if (before.state === "OPEN" && pull.state === "CLOSED") {
    events.push({ kind: "closed", by: byOf(pull.closedBy, viewer) });
    return { looked, events };
  }
  if (pull.state !== "OPEN") return { looked, events };

  // A pull request GitHub had not worked out when the watch started is
  // told once it is found to conflict, without where its base moved.
  if (before.mergeable !== "CONFLICTING" && known === "CONFLICTING") {
    events.push({
      kind: "conflict",
      base: pull.base,
      moved:
        before.mergeable !== null &&
        pull.baseOid !== "" &&
        pull.baseOid !== before.baseOid
          ? pull.baseOid.slice(0, SHORT)
          : null,
    });
  }

  const settled = settledOf(pull);
  if (
    settled !== null &&
    (before.settled?.head !== settled.head ||
      before.settled.result !== settled.result)
  ) {
    const checks = checksOf(pull);
    events.push(
      settled.result === "fail"
        ? { kind: "failed", names: checks.failed, total: pull.checks.length }
        : { kind: "passed", total: checks.passed, merge: pull.queue?.merge },
    );
  }

  // A bot's review is counted with the bots' comments.
  const told = new Set(before.reviews);
  let botReviews = 0;
  for (const review of others(pull.reviews, viewer)) {
    if (!TOLD.has(review.state) || told.has(reviewKey(review))) continue;
    if (review.bot) {
      botReviews += 1;
      continue;
    }
    events.push({
      kind: "review",
      who: review.login,
      state: review.state as "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED",
      comments: review.comments,
    });
  }

  const read = pull.comments.filter((one) => one.at > before.comments);
  const fresh = others(read, viewer);
  // When every comment read is new, more may have come than are read:
  // the conversation's count says how many.
  const unread =
    read.length === pull.comments.length && before.commentCount !== null
      ? Math.max(0, pull.commentCount - before.commentCount - read.length)
      : 0;
  const bots = fresh.filter((one) => one.bot).length + botReviews;
  const count = fresh.length + botReviews + unread;
  if (count > 0) {
    const people = [
      ...new Set(fresh.filter((one) => !one.bot).map((one) => one.login)),
    ];
    events.push({ kind: "comments", count, people, bots });
  }
  return { looked, events };
}

/** Whether a list of events ends the watch. */
export function ends(events: Event[]): "merged" | "closed" | null {
  for (const event of events) {
    if (event.kind === "merged" || event.kind === "closed") return event.kind;
  }
  return null;
}
