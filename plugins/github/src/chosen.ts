/**
 * The repositories the overview's chips were set to by hand, kept on disk
 * so a session's choice outlasts the plugin, the app and a session put
 * away and resumed. A session's choice is kept by the agent's id for it,
 * and a project's, for its page while none of its sessions is on screen,
 * by the project's folder. Each is a list of repositories as the page
 * names them, and an empty list is the choice to see every repository.
 * The file is bounded: a choice not used for a month goes, and past a cap
 * the oldest go first.
 */

import { readFile } from "node:fs/promises";
import { file, writeWhole } from "./store.js";

/** How many choices are kept, of sessions and of projects each. */
export const MAX_CHOSEN = 200;
/** How long a choice is kept after it was last made or its session seen. */
export const KEPT_CHOSEN_MS = 30 * 24 * 60 * 60 * 1000;
/** How stale a running session's choice may grow before it is marked
    used again, which bounds how often the file is written for it. */
export const FRESH_CHOSEN_MS = 24 * 60 * 60 * 1000;

/** One choice: the repositories, and when it was last made or used. */
interface Choice {
  repos: string[];
  at: number;
}

/** The choices of sessions and of projects, in memory and on disk. */
export class Chosen {
  readonly #file: string;
  #sessions = new Map<string, Choice>();
  #projects = new Map<string, Choice>();
  #queue: Promise<unknown> = Promise.resolve();

  constructor(path: string = file("chips.json")) {
    this.#file = path;
  }

  /** Reads the file; one that is missing or is not what it should be
      reads as no choices. Each repository read is held to `valid`. */
  async load(now: number, valid: (repo: string) => boolean): Promise<void> {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(this.#file, "utf8"));
    } catch {
      return;
    }
    if (typeof value !== "object" || value === null) return;
    const { sessions, projects } = value as Record<string, unknown>;
    this.#sessions = choicesOf(sessions, valid);
    this.#projects = choicesOf(projects, valid);
    this.prune(now);
  }

  /** A session's choice, or null when it made none. */
  ofSession(session: string): string[] | null {
    return this.#sessions.get(session)?.repos ?? null;
  }

  /** A project's choice, or null when none was made. */
  ofProject(project: string): string[] | null {
    return this.#projects.get(project)?.repos ?? null;
  }

  /** A session chose. */
  setSession(session: string, repos: string[], now: number): void {
    this.#sessions.set(session, { repos, at: now });
    this.prune(now);
  }

  /** A project's page chose while none of its sessions was on screen. */
  setProject(project: string, repos: string[], now: number): void {
    this.#projects.set(project, { repos, at: now });
    this.prune(now);
  }

  /** A session is running, so its choice is in use. Answers whether it
      has one. */
  seen(session: string, now: number): boolean {
    const had = this.#sessions.get(session);
    if (had === undefined) return false;
    had.at = now;
    return true;
  }

  /** Sessions are still running, so their choices are in use. Marks
      those not marked for a day, and answers whether there were any. */
  using(sessions: Iterable<string>, now: number): boolean {
    let marked = false;
    for (const session of sessions) {
      const had = this.#sessions.get(session);
      if (had === undefined || now - had.at < FRESH_CHOSEN_MS) continue;
      had.at = now;
      marked = true;
    }
    return marked;
  }

  /** Lets go of what is past keeping. */
  prune(now: number): void {
    this.#sessions = pruned(this.#sessions, now);
    this.#projects = pruned(this.#projects, now);
  }

  /** Resolves once the writes on their way are done. */
  async written(): Promise<void> {
    await this.#queue;
  }

  /** Writes the choices, after any write already on its way. */
  save(): Promise<void> {
    const text = `${JSON.stringify(
      {
        version: 1,
        sessions: Object.fromEntries(this.#sessions),
        projects: Object.fromEntries(this.#projects),
      },
      null,
      2,
    )}\n`;
    const write = (): Promise<void> => writeWhole(this.#file, text);
    const next = this.#queue.then(write, write);
    this.#queue = next.catch(() => undefined);
    return next;
  }
}

function choicesOf(
  value: unknown,
  valid: (repo: string) => boolean,
): Map<string, Choice> {
  const out = new Map<string, Choice>();
  if (typeof value !== "object" || value === null) return out;
  for (const [key, kept] of Object.entries(value)) {
    if (key === "" || typeof kept !== "object" || kept === null) continue;
    const { repos, at } = kept as Record<string, unknown>;
    if (typeof at !== "number" || !Array.isArray(repos)) continue;
    if (!repos.every((one) => typeof one === "string" && valid(one))) {
      continue;
    }
    out.set(key, { repos: repos as string[], at });
  }
  return out;
}

function pruned(kept: Map<string, Choice>, now: number): Map<string, Choice> {
  const live = [...kept].filter(([, one]) => now - one.at < KEPT_CHOSEN_MS);
  if (live.length <= MAX_CHOSEN) return new Map(live);
  return new Map(live.sort((a, b) => b[1].at - a[1].at).slice(0, MAX_CHOSEN));
}
