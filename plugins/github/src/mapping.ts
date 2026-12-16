/**
 * Which pull requests are a session's. A pull request is the session's
 * that ran the command that made it, as a claim the plugin keeps. Failing
 * a claim, a session working in the worktree the app made for it also has
 * the pull requests whose head is its branch, from one of its folder's
 * remotes, in its folder's repository. A folder alone never makes one
 * anyone's. A session that started others also shows theirs, and those of
 * the sessions they started, apart from its own.
 */

import { repoKey, refOfKey, type PullRef, type Repo } from "./address.js";
import type { Place } from "./place.js";
import type { Pull } from "./pulls.js";

/** A session as the plugin keeps it. */
export interface Session {
  id: string;
  project: string;
  cwd: string;
  /** Whether the folder is a worktree the app made for this session. */
  worktree: boolean;
  /** The worktree's branch, when the app knows it. */
  branch: string | null;
  /** The session that started this one, when the app said. */
  startedBy: string | null;
  /** The session's name, or null when it has none or the app does not
      say. */
  name: string | null;
  /** The session this one goes on from under a new id, when the app
      said. */
  continues?: string | null;
}

/** Which session started a session, kept after either has ended. */
export interface Link {
  /** The session that started it. */
  by: string;
  /** When the link was first known, which orders a starter's sessions. */
  at: number;
  /** The session's name and branch as last told, which name it once it
      has ended. */
  name: string | null;
  branch: string | null;
}

/** How long a merged or closed pull request is still shown. */
export const KEPT_CLOSED_MS = 3 * 24 * 60 * 60 * 1000;

/** What the rule reads. */
export interface World {
  sessions: ReadonlyMap<string, Session>;
  /** The pull requests each session claimed, by session id. A pull
      request is claimed by one session at most. */
  claims: ReadonlyMap<string, readonly string[]>;
  /** Each folder's repository, or null for a folder that has none. */
  places: ReadonlyMap<string, Place | null>;
  /** Every pull request read, by key. */
  pulls: ReadonlyMap<string, Pull>;
  /** The keys found for a branch, by `branchKey`. */
  branches: ReadonlyMap<string, readonly string[]>;
  /** Which session started which, by the started session's id. */
  links: ReadonlyMap<string, Link>;
  now: number;
}

/** The key of a branch in a repository. */
export function branchKey(repo: Repo, branch: string): string {
  return `${repoKey(repo)}\u0000${branch}`;
}

/** The session that claimed a pull request, or null. */
export function claimerOf(world: World, key: string): string | null {
  for (const [session, keys] of world.claims) {
    if (keys.includes(key)) return session;
  }
  return null;
}

/** Whether a pull request is still shown: open, not read yet, or merged
    or closed a short while ago. */
export function current(world: World, key: string): boolean {
  const pull = world.pulls.get(key);
  if (pull === undefined || pull.state === "OPEN") return true;
  return pull.closedAt === null || world.now - pull.closedAt < KEPT_CLOSED_MS;
}

/** The pull requests that are the session's own, claims first. */
export function owned(world: World, id: string): string[] {
  const own: string[] = [];
  const add = (key: string): void => {
    if (!own.includes(key) && current(world, key)) own.push(key);
  };
  for (const key of world.claims.get(id) ?? []) add(key);
  for (const key of onBranch(world, id)) {
    const claimer = claimerOf(world, key);
    if (claimer === null || claimer === id) add(key);
  }
  return own;
}

/** The pull requests whose head is the branch of the worktree the app
    made for a session, from one of its folder's remotes, whoever claimed
    them. */
export function onBranch(world: World, id: string): string[] {
  const session = world.sessions.get(id);
  if (session === undefined || !session.worktree || session.branch === null) {
    return [];
  }
  const place = world.places.get(session.cwd);
  if (place === undefined || place === null) return [];
  const from = new Set(place.remotes.map(repoKey));
  const found: string[] = [];
  for (const key of world.branches.get(branchKey(place.base, session.branch)) ??
    []) {
    const pull = world.pulls.get(key);
    if (pull === undefined || pull.head !== session.branch) continue;
    if (pull.headRepo === null || !from.has(repoKey(pull.headRepo))) continue;
    found.push(key);
  }
  return found;
}

/** The sessions a pull request is the own of. */
export function owners(world: World, key: string): string[] {
  return [...world.sessions.keys()].filter((id) =>
    owned(world, id).includes(key),
  );
}

/** The sessions a session started, and those they started in turn, each
    followed by its own, in the order they were started. */
export function startedUnder(world: World, id: string): string[] {
  const children = new Map<string, { id: string; at: number }[]>();
  for (const [child, link] of world.links) {
    const list = children.get(link.by) ?? [];
    list.push({ id: child, at: link.at });
    children.set(link.by, list);
  }
  const under: string[] = [];
  const met = new Set([id]);
  const walk = (from: string): void => {
    const list = [...(children.get(from) ?? [])].sort(
      (a, b) => a.at - b.at || a.id.localeCompare(b.id),
    );
    for (const child of list) {
      if (met.has(child.id)) continue;
      met.add(child.id);
      under.push(child.id);
      walk(child.id);
    }
  };
  walk(id);
  return under;
}

/** The pull requests of the sessions a session started, at any depth,
    with the session that made each, leaving out the session's own. */
export function fromStarted(
  world: World,
  id: string,
): { key: string; by: string }[] {
  const shown = new Set(owned(world, id));
  const found: { key: string; by: string }[] = [];
  for (const child of startedUnder(world, id)) {
    for (const key of owned(world, child)) {
      if (shown.has(key)) continue;
      shown.add(key);
      found.push({ key, by: child });
    }
  }
  return found;
}

/** The sessions whose rows are told of a change to a pull request: the
    running sessions it is the own of, or, when none runs, the nearest
    running session up the chain from the one that claimed it. */
export function toldOf(world: World, key: string): string[] {
  const own = owners(world, key);
  if (own.length > 0) return own;
  let at = claimerOf(world, key);
  const met = new Set<string>();
  while (at !== null && !met.has(at)) {
    if (world.sessions.has(at)) return [at];
    met.add(at);
    at = world.links.get(at)?.by ?? null;
  }
  return [];
}

/** What to read: every pull request a known session, or a session one
    started at any depth, claimed that is still shown, and every made
    worktree's branch in its folder's repository. */
export function wanted(world: World): {
  refs: PullRef[];
  branches: { repo: Repo; branch: string }[];
} {
  const refs = new Map<string, PullRef>();
  const branches = new Map<string, { repo: Repo; branch: string }>();
  for (const session of world.sessions.values()) {
    for (const id of [session.id, ...startedUnder(world, session.id)]) {
      for (const key of world.claims.get(id) ?? []) {
        const ref = refOfKey(key);
        if (ref !== null && current(world, key)) refs.set(key, ref);
      }
    }
    if (!session.worktree || session.branch === null) continue;
    const place = world.places.get(session.cwd);
    if (place === undefined || place === null) continue;
    branches.set(branchKey(place.base, session.branch), {
      repo: place.base,
      branch: session.branch,
    });
  }
  return { refs: [...refs.values()], branches: [...branches.values()] };
}
