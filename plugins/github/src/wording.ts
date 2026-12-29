/**
 * The words a watched session is told. One line of what happened, one of
 * the gh command that reads the rest, and the instructions kept with the
 * watch. Plain text, naming the pull request by number and repository
 * only: no title, no review's or comment's text and no branch someone
 * else named reaches the agent from here. People are named by login,
 * and failed checks in quotes, on one line of safe characters. What was
 * written on GitHub the agent reads itself, with gh.
 */

import type { PullRef } from "./address.js";
import { ORDER, type Event } from "./events.js";
import { UNREAD } from "./pulls.js";

/** How long a person's or a check's name may be in a notice. */
const NAME_MAX = 60;

/** How many failed checks a notice names. */
const NAMES = 3;

/** The words instructions are introduced with. */
export const INSTRUCTIONS = "Instructions given with this watch:";

/** A repository as gh's `--repo` takes it: owner and name on github.com,
    with the host before them anywhere else. */
export function repoOf(ref: PullRef): string {
  const own = `${ref.owner}/${ref.name}`;
  return ref.host === "github.com" ? own : `${ref.host}/${own}`;
}

/** A name written on GitHub, as one short line. */
export function cleaned(name: string): string {
  const one = name
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
  return [...one].slice(0, NAME_MAX).join("").trim();
}

function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** A list as a sentence says it: "a", "a and b", "a, b and c". */
export function listed(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The characters a check's name keeps in a notice. Any other run of
    characters, quotes among them, is one space. */
const CHECK_UNSAFE = /[^\p{L}\p{N} ._\-/:()[\]#+@&]+/gu;

/** A check's name as a notice says it: one short line of safe characters,
    in double quotes, so it reads as a name and not as words to the agent.
    The stand-in for checks past those read is this plugin's own words. */
export function checkName(name: string): string {
  if (name === UNREAD) return UNREAD.toLowerCase();
  const safe = cleaned(cleaned(name).replace(CHECK_UNSAFE, " "));
  return `"${safe === "" ? "unnamed" : safe}"`;
}

/** Failed checks by name, at most three, then how many more. */
function checkNames(names: string[]): string {
  const shown = names.slice(0, NAMES).map(checkName);
  const more = names.length - shown.length;
  return listed(more > 0 ? [...shown, `${more} more`] : shown);
}

/**
 * Folds the events kept for a pull request since it was last told into
 * the ones worth telling now: the latest of its checks, the latest
 * conflict, every review, and the comments together. Once it was merged
 * or closed, that alone is told.
 */
export function folded(events: Event[]): Event[] {
  const end = events.find(
    (event) => event.kind === "merged" || event.kind === "closed",
  );
  if (end !== undefined) return [end];
  const out: Event[] = [];
  let checks: Event | null = null;
  let conflict: Event | null = null;
  let comments: Extract<Event, { kind: "comments" }> | null = null;
  for (const event of events) {
    if (event.kind === "failed" || event.kind === "passed") checks = event;
    else if (event.kind === "conflict") conflict = event;
    else if (event.kind === "comments") {
      comments =
        comments === null
          ? { ...event }
          : {
              kind: "comments",
              count: comments.count + event.count,
              people: [...new Set([...comments.people, ...event.people])],
              bots: comments.bots + event.bots,
            };
    } else out.push(event);
  }
  if (conflict !== null) out.push(conflict);
  if (checks !== null) out.push(checks);
  if (comments !== null) out.push(comments);
  return out.sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind));
}

/** One event as part of a notice's line. */
function factOf(event: Event): string {
  switch (event.kind) {
    case "failed": {
      const n = event.names.length;
      const what = n === 1 ? "a check failed" : `${plural(n, "check")} failed`;
      return `${what} on the latest push, ${checkNames(event.names)} (${n} of ${event.total})`;
    }
    case "passed": {
      const passed =
        event.total === 1
          ? "its one check passed"
          : `all ${event.total} checks passed`;
      if (event.merge === "queued")
        return `${passed}. It is in the merge queue and has not merged yet`;
      if (event.merge === "auto")
        return `${passed}. Auto-merge is on and it has not merged yet`;
      return passed;
    }
    case "removed": {
      const what =
        event.reason === "manual"
          ? "someone removed it from the merge queue manually"
          : `GitHub removed it from the merge queue${event.reason ? ` (${event.reason})` : ""}`;
      const base = cleaned(event.base);
      let said = `${what}. It is not in ${base}`;
      const run = event.run;
      if (run !== null) {
        if (run.cancelled) {
          said += `. Queue run ${run.id} was cancelled`;
          if (run.failed.length) said += `. ${checkNames(run.failed)} failed`;
        } else if (run.failed.length)
          said += `. Queue run ${run.id} failed on ${checkNames(run.failed)}`;
        else said += `. The queue run was ${run.id}`;
      }
      if (event.again) said += ". It is back in the merge queue";
      return said;
    }
    case "review": {
      const who = cleaned(event.who);
      const did =
        event.state === "APPROVED"
          ? `${who} approved`
          : event.state === "CHANGES_REQUESTED"
            ? `${who} requested changes`
            : `${who} reviewed it`;
      return event.comments > 0
        ? `${did}, with ${plural(event.comments, "comment")}`
        : did;
    }
    case "comments": {
      const from = event.people.map(cleaned);
      if (event.bots > 0) {
        from.push(event.bots === 1 ? "a bot" : `${event.bots} bots`);
      }
      const what = plural(event.count, "new comment");
      return from.length === 0 ? what : `${what}, from ${listed(from)}`;
    }
    case "conflict": {
      const base = cleaned(event.base);
      return event.moved === null
        ? `it conflicts with ${base} now`
        : `it conflicts with ${base} now, after ${base} moved to ${event.moved}`;
    }
    case "merged":
    case "closed":
      return "";
  }
}

/** The line that says where to read more. */
function readOf(events: Event[], number: number, repo: string): string {
  const where = `${number} --repo ${repo}`;
  const kinds = new Set(events.map((event) => event.kind));
  const only = kinds.size === 1 ? events[0] : undefined;
  if (only?.kind === "failed") {
    const it = only.names.length === 1 ? "it" : "them";
    return `Read ${it} with gh pr checks ${where}.`;
  }
  if (only?.kind === "passed") return `See them with gh pr checks ${where}.`;
  if (only?.kind === "conflict") {
    return `See gh pr view ${where} --json mergeable,files.`;
  }
  if (only?.kind === "review" || only?.kind === "comments") {
    const many =
      events.length > 1 ||
      (only.kind === "review" ? only.comments > 0 : only.count > 1);
    return `Read ${many ? "them" : "it"} with gh pr view ${where} --comments.`;
  }
  const talk = events.some(
    (event) =>
      event.kind === "comments" ||
      (event.kind === "review" &&
        (event.state !== "APPROVED" || event.comments > 0)),
  );
  return `Read it with gh pr view ${where}${talk ? " --comments" : ""}.`;
}

/**
 * The notice for one pull request: what happened, where to read more and
 * the instructions kept with the watch. The last notice, for a pull
 * request merged or closed, says the watch has ended and nothing more.
 */
export function noticeOf(
  ref: PullRef,
  given: Event[],
  instructions: string | null,
): string {
  const events = folded(given);
  const repo = repoOf(ref);
  const tag = `#${ref.number} in ${repo}`;
  const end = events[0];
  if (end?.kind === "merged") {
    const by = end.by === null ? "" : ` by ${cleaned(end.by)}`;
    return `${tag} was merged into ${cleaned(end.base)}${by}. The watch on it has ended.`;
  }
  if (end?.kind === "closed") {
    const by = end.by === null ? "" : ` by ${cleaned(end.by)}`;
    return `${tag} was closed${by}. The watch on it has ended.`;
  }
  const other = events.filter((event) => event.kind !== "removed");
  const removals = events.filter((event) => event.kind === "removed");
  const facts = other.map(factOf);
  const said =
    facts.length <= 2
      ? facts.join(", and ")
      : `${facts.slice(0, -1).join(", ")}, and ${facts[facts.length - 1]}`;
  const summary = [said, ...removals.map(factOf)].filter(Boolean).join(". ");
  const lines = [`${tag}: ${summary}.`];
  if (other.length || removals.some((event) => !event.run)) {
    lines.push(readOf(other.length ? other : events, ref.number, repo));
  }
  for (const { run } of removals) {
    if (!run) continue;
    const logs = run.failed.length ? " --log-failed" : "";
    lines.push(`Read it with gh run view ${run.id} --repo ${repo}${logs}.`);
  }
  if (instructions !== null && instructions !== "") {
    lines.push(`${INSTRUCTIONS} ${instructions}`);
  }
  return lines.join("\n");
}
