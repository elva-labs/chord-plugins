/**
 * The pull requests sessions watch, kept on disk by agent session id so a
 * watch outlasts a quit and a resume, and what each watched session is
 * told. What happens to a watched pull request is kept as events until
 * the session has them, so a session that cannot take a line now, a busy
 * terminal and a restart lose nothing: the next line says everything not
 * yet told. A session is told one line at a time, at least GAP_MS apart
 * and PER_HOUR an hour at most, the bounds the app holds a plugin to. A
 * line the app does not put to the session goes on its row instead.
 */

import { readFile } from "node:fs/promises";
import { pullKey, type PullRef } from "./address.js";
import {
  ends,
  first,
  removalsSince,
  since,
  type Event,
  type Looked,
} from "./events.js";
import type { Pull, QueueStart } from "./pulls.js";
import type { Clock } from "./schedule.js";
import { file, KEPT_SESSION_MS, MAX_SESSIONS, writeWhole } from "./store.js";
import { noticeOf } from "./wording.js";

/** How long a watch's instructions may be, in bytes, so a notice stays
    inside the line the app takes. */
export const INSTRUCTIONS_MAX = 2 * 1024;

/** The longest line the app tells a session, in bytes. */
export const TEXT_MAX = 4 * 1024;

/** The least time between two lines to one session, and how many it is
    told in an hour. */
export const GAP_MS = 10_000;
export const HOUR_MS = 60 * 60_000;
export const PER_HOUR = 12;

/** Who started a watch. */
export type By = "agent" | "user";

/** One watch. */
export interface Kept {
  project: string;
  /** The pull request, as the watch was started on it. */
  ref: PullRef;
  instructions: string | null;
  /** When it started. */
  since: number;
  by: By;
  /** What the last read found, or null before the first. */
  looked: Looked | null;
  /** What happened and is not told yet, oldest first. */
  pending: Event[];
  /** How it ended, once it was merged or closed: it goes once that is
      told. */
  ended: "merged" | "closed" | null;
}

/** What the watches say to the app. */
export interface Teller {
  /** Tells a session a line, answering with its id. */
  tell(session: string, text: string): string;
  /** Puts a line on a session's row. */
  notify(project: string, session: string, text: string): void;
  /** A session's fold and mark may show something else now. */
  changed(project: string, session: string): void;
}

/** A line on its way to a session: its id, how many of each watch's
    events it holds, and whether a busy terminal holds it. */
interface Flight {
  id: string;
  parts: { key: string; count: number; line: string }[];
  held: boolean;
}

interface Session {
  /** When the session was last seen running. */
  seen: number;
  pulls: Map<string, Kept>;
}

export class Watches {
  readonly #file: string;
  readonly #clock: Clock;
  #out: Teller | null = null;
  #sessions = new Map<string, Session>();
  readonly #flights = new Map<string, Flight>();
  /** A merge during a restart supersedes a removal waiting on disk. */
  readonly #unread = new Set<string>();
  readonly #away = new Set<string>();
  readonly #told = new Map<string, number[]>();
  readonly #waits = new Map<string, () => void>();
  #ready = false;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(clock: Clock, path: string = file("watches.json")) {
    this.#clock = clock;
    this.#file = path;
  }

  /** Where the watches speak. Nothing is told before this and `ready`. */
  attach(out: Teller): void {
    this.#out = out;
  }

  /** Reads the file; one that is missing or unsound reads as no
      watches. */
  async load(now: number): Promise<void> {
    let value: unknown;
    try {
      value = JSON.parse(await readFile(this.#file, "utf8"));
    } catch {
      return;
    }
    const sessions = isObject(value) ? value.sessions : null;
    if (!isObject(sessions)) return;
    for (const [id, kept] of Object.entries(sessions)) {
      if (!isObject(kept) || typeof kept.seen !== "number") continue;
      if (!isObject(kept.pulls)) continue;
      const pulls = new Map<string, Kept>();
      for (const [key, one] of Object.entries(kept.pulls)) {
        const sound = soundKept(one);
        if (sound === null || pullKey(sound.ref) !== key) continue;
        pulls.set(key, sound);
        if (
          sound.ended === null &&
          sound.pending.some((event) => event.kind === "removed")
        ) {
          this.#unread.add(key);
        }
      }
      if (pulls.size > 0) this.#sessions.set(id, { seen: kept.seen, pulls });
    }
    this.prune(now, []);
  }

  /** Writes the watches, after any write already on its way. */
  save(): Promise<void> {
    const sessions: Record<string, unknown> = {};
    for (const [id, session] of this.#sessions) {
      sessions[id] = {
        seen: session.seen,
        pulls: Object.fromEntries(session.pulls),
      };
    }
    const text = `${JSON.stringify({ version: 1, sessions }, null, 2)}\n`;
    const write = (): Promise<void> => writeWhole(this.#file, text);
    const next = this.#queue.then(write, write);
    this.#queue = next.catch(() => undefined);
    return next;
  }

  /** Resolves once the writes on their way are done. */
  async written(): Promise<void> {
    await this.#queue;
  }

  /** Starts a session's watch on a pull request, or gives one it has new
      instructions. What the pull request is now is looked at on the next
      read. */
  start(
    id: string,
    project: string,
    ref: PullRef,
    instructions: string | null,
    by: By,
    now: number,
  ): Kept {
    const said = instructions?.trim() ?? "";
    if (Buffer.byteLength(said, "utf8") > INSTRUCTIONS_MAX) {
      throw new Error(
        `instructions are ${INSTRUCTIONS_MAX} bytes at most, so each notice fits`,
      );
    }
    const key = pullKey(ref);
    const session = this.#sessions.get(id) ?? { seen: now, pulls: new Map() };
    session.seen = now;
    const had = session.pulls.get(key);
    const kept: Kept =
      had !== undefined && had.ended === null
        ? { ...had, project, instructions: said || null }
        : {
            project,
            ref: {
              host: ref.host,
              owner: ref.owner,
              name: ref.name,
              number: ref.number,
            },
            instructions: said || null,
            since: now,
            by,
            looked: null,
            pending: [],
            ended: null,
          };
    session.pulls.set(key, kept);
    this.#sessions.set(id, session);
    void this.save().catch(() => undefined);
    return kept;
  }

  /** Ends a session's watch on a pull request. Answers whether there was
      one. */
  stop(id: string, key: string): boolean {
    const session = this.#sessions.get(id);
    const kept = session?.pulls.get(key);
    if (session === undefined || kept === undefined || kept.ended !== null) {
      return false;
    }
    session.pulls.delete(key);
    if (session.pulls.size === 0) this.#sessions.delete(id);
    void this.save().catch(() => undefined);
    return true;
  }

  /** A session's watch on a pull request, while it is on. */
  of(id: string, key: string): Kept | null {
    const kept = this.#sessions.get(id)?.pulls.get(key);
    return kept === undefined || kept.ended !== null ? null : kept;
  }

  /** A session's watches that are on, oldest first. */
  watched(id: string): [string, Kept][] {
    const pulls = this.#sessions.get(id)?.pulls;
    if (pulls === undefined) return [];
    return [...pulls]
      .filter(([, kept]) => kept.ended === null)
      .sort((a, b) => a[1].since - b[1].since);
  }

  /** The pull requests watched by any session, by key, which are read
      whether or not the session runs. */
  keys(): Map<string, PullRef & { queueFrom: QueueStart }> {
    const keys = new Map<string, PullRef & { queueFrom: QueueStart }>();
    for (const session of this.#sessions.values()) {
      for (const [key, kept] of session.pulls) {
        if (kept.ended !== null) continue;
        // All the watches on this pull request share the earliest read.
        const last = kept.looked?.removed;
        const since = last?.at ?? kept.since;
        if (since < (keys.get(key)?.queueFrom.since ?? Infinity)) {
          keys.set(key, {
            ...kept.ref,
            queueFrom: { since, after: last?.cursor },
          });
        }
      }
    }
    return keys;
  }

  /**
   * Takes in what a read found of a pull request, for every session that
   * watches it: what happened since it was last looked at is kept, and
   * the sessions are told. The first read of a watch takes it as it is,
   * and tells only what already needs action; a pull request found merged
   * or closed then has nothing left to watch.
   */
  read(pull: Pull, viewer: string | null): void {
    const resumed = this.#unread.delete(pull.key);
    let saving = false;
    for (const [id, session] of this.#sessions) {
      const kept = session.pulls.get(pull.key);
      if (kept === undefined || kept.ended !== null) continue;
      saving = true;
      if (kept.looked === null && pull.state !== "OPEN") {
        session.pulls.delete(pull.key);
        if (session.pulls.size === 0) this.#sessions.delete(id);
        this.#out?.changed(kept.project, id);
        continue;
      }
      const { looked, events } =
        kept.looked === null
          ? first(pull, viewer)
          : since(kept.looked, pull, viewer);
      removalsSince(kept.since, looked, pull, events);
      if (pull.queue) {
        for (const pending of kept.pending) {
          if (pending.kind === "passed") pending.merge = pull.queue.merge;
          if (pending.kind === "removed")
            pending.again = pull.queue.merge === "queued";
        }
      }
      kept.looked = looked;
      if (events.length === 0 && !resumed) continue;
      kept.pending.push(...events);
      kept.ended = ends(events);
      this.flush(id);
    }
    if (saving) void this.save().catch(() => undefined);
  }

  /** The app is there to tell: every session with something to tell is
      told. */
  ready(): void {
    this.#ready = true;
    for (const id of this.#sessions.keys()) this.flush(id);
  }

  /** A session is running again: one that could not take a line is told
      what it missed. */
  back(id: string): void {
    if (!this.#away.delete(id)) return;
    this.flush(id);
  }

  /**
   * Tells a session everything its watches have kept and not told, one
   * notice per pull request in one line, as many as fit. A line already
   * on its way is waited for, unless a busy terminal holds it, when this
   * one takes its place with everything it held and more.
   */
  flush(id: string): void {
    const out = this.#out;
    if (out === null || !this.#ready || this.#away.has(id)) return;
    const flight = this.#flights.get(id);
    if (flight !== undefined && !flight.held) return;
    const waiting = [...(this.#sessions.get(id)?.pulls ?? [])]
      .filter(
        ([key, kept]) => kept.pending.length > 0 && !this.#unread.has(key),
      )
      .sort((a, b) => a[1].since - b[1].since);
    if (waiting.length === 0) return;
    const now = this.#clock.now();
    const wait = this.#wait(id, now);
    if (wait > 0) {
      if (!this.#waits.has(id)) {
        this.#waits.set(
          id,
          this.#clock.after(wait, () => {
            this.#waits.delete(id);
            this.flush(id);
          }),
        );
      }
      return;
    }
    const parts: Flight["parts"] = [];
    const notices: string[] = [];
    for (const [key, kept] of waiting) {
      const instructions = kept.ended === null ? kept.instructions : null;
      let count = kept.pending.length;
      let notice = noticeOf(kept.ref, kept.pending, instructions);
      // Several removals can each carry their own checks and command.
      // Acknowledge only what fits, leaving the rest for the next line.
      while (count > 1 && Buffer.byteLength(notice, "utf8") > TEXT_MAX) {
        count = Math.floor(count / 2);
        notice = noticeOf(kept.ref, kept.pending.slice(0, count), instructions);
      }
      const text = [...notices, notice].join("\n\n");
      if (notices.length > 0 && Buffer.byteLength(text, "utf8") > TEXT_MAX) {
        break;
      }
      notices.push(notice);
      parts.push({
        key,
        count,
        line: notice.split("\n")[0] ?? notice,
      });
    }
    if (parts.length === 0) return;
    const told = this.#told.get(id) ?? [];
    told.push(now);
    this.#told.set(id, told);
    let sent: string;
    try {
      sent = out.tell(id, notices.join("\n\n"));
    } catch {
      this.#flights.delete(id);
      this.#fallBack(id, parts);
      return;
    }
    this.#flights.set(id, { id: sent, parts, held: false });
  }

  /** What came of a line told to a session. */
  told(sent: string, id: string, outcome: string): void {
    const flight = this.#flights.get(id);
    if (flight === undefined || flight.id !== sent) return;
    switch (outcome) {
      case "held":
        flight.held = true;
        return;
      case "delivered":
        this.#flights.delete(id);
        this.#settle(id, flight.parts);
        this.flush(id);
        return;
      case "away":
        this.#flights.delete(id);
        this.#away.add(id);
        return;
      case "gone": {
        // The session will not come back: the line goes on its row, and
        // its watches end.
        this.#flights.delete(id);
        this.#fallBack(id, flight.parts);
        const session = this.#sessions.get(id);
        this.#waits.get(id)?.();
        this.#waits.delete(id);
        if (session === undefined) return;
        this.#sessions.delete(id);
        const project = [...session.pulls.values()][0]?.project;
        if (project !== undefined) this.#out?.changed(project, id);
        void this.save().catch(() => undefined);
        return;
      }
      default:
        this.#flights.delete(id);
        this.#fallBack(id, flight.parts);
        this.flush(id);
    }
  }

  /** Lets go of the sessions not seen running for a month, past the most
      kept, and notes the ones running now as seen. */
  prune(now: number, running: Iterable<string>): void {
    for (const id of running) {
      const session = this.#sessions.get(id);
      if (session !== undefined) session.seen = now;
    }
    for (const [id, session] of this.#sessions) {
      if (now - session.seen >= KEPT_SESSION_MS) this.#sessions.delete(id);
    }
    if (this.#sessions.size <= MAX_SESSIONS) return;
    const newest = [...this.#sessions].sort((a, b) => b[1].seen - a[1].seen);
    this.#sessions = new Map(newest.slice(0, MAX_SESSIONS));
  }

  /** Stops every timer. */
  close(): void {
    for (const cancel of this.#waits.values()) cancel();
    this.#waits.clear();
  }

  /** How long before a session may be told another line. */
  #wait(id: string, now: number): number {
    const told = (this.#told.get(id) ?? []).filter((at) => now - at < HOUR_MS);
    this.#told.set(id, told);
    const last = told.at(-1);
    let wait = last === undefined ? 0 : last + GAP_MS - now;
    if (told.length >= PER_HOUR) {
      wait = Math.max(wait, (told[0] as number) + HOUR_MS - now);
    }
    return Math.max(wait, 0);
  }

  /** The session has what a line held: those events are told, and a
      watch whose end was among them goes. */
  #settle(id: string, parts: Flight["parts"]): void {
    const session = this.#sessions.get(id);
    if (session === undefined) return;
    for (const part of parts) {
      const kept = session.pulls.get(part.key);
      if (kept === undefined) continue;
      kept.pending.splice(0, part.count);
      if (kept.ended === null || kept.pending.length > 0) continue;
      session.pulls.delete(part.key);
      this.#out?.changed(kept.project, id);
    }
    if (session.pulls.size === 0) this.#sessions.delete(id);
    void this.save().catch(() => undefined);
  }

  /** A line the app did not put to the session goes on its row, a line
      per pull request, and counts as told. */
  #fallBack(id: string, parts: Flight["parts"]): void {
    const session = this.#sessions.get(id);
    for (const part of parts) {
      const kept = session?.pulls.get(part.key);
      if (kept !== undefined) this.#out?.notify(kept.project, id, part.line);
    }
    this.#settle(id, parts);
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function soundKept(value: unknown): Kept | null {
  if (!isObject(value)) return null;
  if (typeof value.project !== "string" || typeof value.since !== "number") {
    return null;
  }
  const ref = isObject(value.ref) ? value.ref : null;
  if (
    ref === null ||
    typeof ref.host !== "string" ||
    typeof ref.owner !== "string" ||
    typeof ref.name !== "string" ||
    typeof ref.number !== "number"
  ) {
    return null;
  }
  const by: By = value.by === "agent" ? "agent" : "user";
  const ended =
    value.ended === "merged" || value.ended === "closed" ? value.ended : null;
  return {
    project: value.project,
    ref: {
      host: ref.host,
      owner: ref.owner,
      name: ref.name,
      number: ref.number,
    },
    instructions:
      typeof value.instructions === "string" && value.instructions !== ""
        ? value.instructions
        : null,
    since: value.since,
    by,
    looked: soundLooked(value.looked),
    pending: Array.isArray(value.pending)
      ? value.pending.filter(soundEvent)
      : [],
    ended,
  };
}

const isText = (value: unknown): value is string => typeof value === "string";
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** What was looked at, as kept on disk, or null when it is not sound, so
    the pull request is taken as first seen on its next read. */
function soundLooked(value: unknown): Looked | null {
  if (!isObject(value)) return null;
  const { state, settled, reviews, comments, mergeable, baseOid } = value;
  if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") {
    return null;
  }
  if (
    settled !== null &&
    !(
      isObject(settled) &&
      isText(settled.head) &&
      (settled.result === "fail" || settled.result === "pass")
    )
  ) {
    return null;
  }
  if (!Array.isArray(reviews) || !reviews.every(isText)) return null;
  if (!isCount(comments) || !isText(baseOid)) return null;
  if (
    mergeable !== null &&
    mergeable !== "MERGEABLE" &&
    mergeable !== "CONFLICTING"
  ) {
    return null;
  }
  return {
    state,
    settled:
      settled === null
        ? null
        : {
            head: settled.head as string,
            result: settled.result as "fail" | "pass",
          },
    reviews,
    comments,
    commentCount: isCount(value.commentCount) ? value.commentCount : null,
    mergeable,
    baseOid,
    removed:
      isObject(value.removed) &&
      isCount(value.removed.at) &&
      Array.isArray(value.removed.ids) &&
      value.removed.ids.every(isText)
        ? {
            at: value.removed.at,
            ids: value.removed.ids,
            cursor:
              isText(value.removed.cursor) && value.removed.cursor
                ? value.removed.cursor
                : undefined,
          }
        : undefined,
  };
}

/** Whether an event kept on disk is one that can be told. */
function soundEvent(value: unknown): value is Event {
  if (!isObject(value)) return false;
  switch (value.kind) {
    case "failed":
      return (
        Array.isArray(value.names) &&
        value.names.every(isText) &&
        isCount(value.total)
      );
    case "passed":
      return (
        isCount(value.total) &&
        (value.merge == null ||
          value.merge === "queued" ||
          value.merge === "auto")
      );
    case "removed": {
      const run = value.run;
      return (
        isText(value.base) &&
        (value.reason === null ||
          (isText(value.reason) &&
            /^[a-z0-9_]{1,60}$/.test(value.reason) &&
            value.reason !== "merged" &&
            value.reason !== "already_merged")) &&
        typeof value.again === "boolean" &&
        (run === null ||
          (isObject(run) &&
            isCount(run.id) &&
            Number.isSafeInteger(run.id) &&
            run.id > 0 &&
            typeof run.cancelled === "boolean" &&
            Array.isArray(run.failed) &&
            run.failed.every(isText)))
      );
    }
    case "review":
      return (
        isText(value.who) &&
        (value.state === "APPROVED" ||
          value.state === "CHANGES_REQUESTED" ||
          value.state === "COMMENTED") &&
        isCount(value.comments)
      );
    case "comments":
      return (
        isCount(value.count) &&
        Array.isArray(value.people) &&
        value.people.every(isText) &&
        isCount(value.bots)
      );
    case "conflict":
      return (
        isText(value.base) && (value.moved === null || isText(value.moved))
      );
    case "merged":
      return isText(value.base) && (value.by === null || isText(value.by));
    case "closed":
      return value.by === null || isText(value.by);
    default:
      return false;
  }
}
