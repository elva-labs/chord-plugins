/**
 * The plugin at work: the sessions the app told of, the pull requests read
 * for them, and what each session's fold and mark show. A read asks every
 * repository once for what is wanted there, tells what changed on the
 * rows of the sessions whose pull requests they are, and sends again only
 * the folds and marks that changed. gh, git, the file, the clock and the
 * app are all handed in, so a test can stand in for each.
 */

import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  pullKey,
  pullOfUrl,
  pullUrls,
  refOfKey,
  repoKey,
  wordsOf,
  type PullRef,
  type Repo,
  type Words,
} from "./address.js";
import {
  detailOf,
  headerOf,
  rowsOf,
  startedRowsOf,
  makerName,
  type Heard,
  type Line,
  type Started,
  type View,
} from "./app.js";
import {
  Missing,
  said,
  saysSignedOut,
  type Gh,
  type Need,
  type Run,
  type Trouble,
} from "./gh.js";
import {
  branchKey,
  claimerOf,
  current,
  fromStarted,
  onBranch,
  owned,
  owners,
  toldOf,
  wanted,
  type Session,
  type World,
} from "./mapping.js";
import { notice, type Seen } from "./notices.js";
import { Pauses } from "./pauses.js";
import { placeOf, type Place, type Remotes } from "./place.js";
import {
  asksOf,
  readRepo,
  type Ask,
  type Pull,
  type Read,
  type Rights,
} from "./pulls.js";
import { Schedule, type Clock, type Outcome } from "./schedule.js";
import { readyToMerge, tallyOf, type Tally } from "./standing.js";
import type { Store } from "./store.js";
import { Watches, type By } from "./watches.js";
import { listed, repoOf } from "./wording.js";

/** What the plugin tells the app. */
export interface Out {
  /** Sends a session's fold again. */
  fold(project: string, session: string): void;
  /** Puts the mark on a session's row, or takes it away. */
  mark(project: string, session: string, sign: Tally | null): void;
  /** Puts a line on a session's row. */
  notify(project: string, session: string, text: string): void;
  /** Tells a session a line in its conversation, answering with the
      line's id. Without it a watched session's notices go on its row. */
  tell?(session: string, text: string): string;
}

/** What the plugin works with. */
export interface Needs {
  gh: Gh;
  remotes: Remotes;
  store: Store;
  clock: Clock;
  out: Out;
  /** The rate-limited hosts, when other readers share them. */
  pauses?: Pauses;
  /** The watches, kept beside the claims unless given. */
  watches?: Watches;
}

/** How long session news waits for more before a read, so the sessions
    told together at the start are read together. */
export const SETTLE_MS = 250;

/** Below this many calls left, a host is not read again until its count
    starts again. */
export const LOW_RATE = 100;

/** How long what gh said of the hosts it is signed in to holds. */
export const HOSTS_MS = 10 * 60_000;

/** How many times gh is asked of its hosts while a made worktree's
    remote is on a host it is not signed in to, before it is asked no more
    until Refresh. */
export const HOST_TRIES = 3;

/** How new a pull request found by looking must be for a `gh pr create`
    whose output was held back to claim it. */
export const MADE_MS = 10 * 60_000;

/** How often a watched open pull request is read, and how often for a
    while after its head moved. */
export const WATCHED_MS = 60_000;
export const PUSHED_MS = 30_000;
export const PUSHED_FOR_MS = 10 * 60_000;

/** The permissions that may merge. */
const MERGERS = new Set(["ADMIN", "MAINTAIN", "WRITE"]);

/** What gh prints when the pull request it was asked to make is there. */
const EXISTS = /already exists/i;

/** The hosts gh is known to be for without asking it. */
export function obvious(host: string): boolean {
  return host === "github.com" || host.endsWith(".ghe.com");
}

const NOTHING: View = { lines: [], trouble: null, need: null };

/** A pull request named without its host: by owner/repo#number, or, when
    `repo` is null, by a number the session has none of. */
interface Unplaced {
  number: number;
  repo: { owner: string; name: string } | null;
}

export class Watch {
  readonly #gh: Gh;
  readonly #remotes: Remotes;
  readonly #store: Store;
  readonly #clock: Clock;
  readonly #out: Out;
  /** The sessions running. */
  readonly #sessions = new Map<string, Session>();
  readonly #places = new Map<string, Place | null>();
  /** Why git could not list the remotes of a made worktree's folder at the
      last read, by folder. */
  #unread = new Map<string, string>();
  readonly #pulls = new Map<string, Pull>();
  readonly #branches = new Map<string, string[]>();
  readonly #rights = new Map<string, Rights>();
  readonly #viewers = new Map<string, string | null>();
  /** What stood in the way of the last read of each repository, by
      `repoKey`. */
  #troubles = new Map<string, Trouble>();
  /** The rate-limited hosts. */
  readonly #paused: Pauses;
  /** The hosts gh is signed in to, as it last said, and when it said, or
      null before it said. */
  #hosts: Set<string> | null = null;
  #hostsAt = 0;
  /** How many times gh was asked of its hosts, and how many of the reads
      in a row that asked found a wanted branch on a host not among them. */
  #hostAsks = 0;
  /** What the last check found gh lacking, or null when it has all it
      needs or could not tell. */
  #need: Need | null = null;
  #hostTries = 0;
  /** The repositories GitHub could not find, by `repoKey`, left unread
      until Refresh. Their claims stay on disk. */
  readonly #gone = new Map<string, Trouble>();
  readonly #seen = new Map<string, Seen>();
  readonly #folds = new Map<string, string>();
  readonly #marks = new Map<string, string>();
  readonly #watches: Watches;
  /** Hosts whose schema rejected the merge queue fields. */
  readonly #withoutQueue = new Set<string>();
  /** When each watched pull request's head was last seen to move. */
  readonly #moved = new Map<string, number>();
  #settle: (() => void) | null = null;
  readonly schedule: Schedule;

  constructor(needs: Needs) {
    this.#gh = needs.gh;
    this.#remotes = needs.remotes;
    this.#store = needs.store;
    this.#clock = needs.clock;
    this.#out = needs.out;
    this.#paused = needs.pauses ?? new Pauses();
    this.schedule = new Schedule(needs.clock, () => this.#read());
    this.#watches =
      needs.watches ??
      new Watches(needs.clock, join(dirname(needs.store.path), "watches.json"));
    const out = needs.out;
    this.#watches.attach({
      tell: (session, text) => {
        if (out.tell === undefined) throw new Error("nothing to tell with");
        return out.tell(session, text);
      },
      notify: (project, session, text) => out.notify(project, session, text),
      changed: () => {
        this.#send(this.#world(this.#clock.now()));
      },
    });
  }

  /** Reads the claims and the watches kept on disk, checks that gh is
      there and signed in, and reads soon when a pull request is
      watched. */
  async start(): Promise<void> {
    const now = this.#clock.now();
    await Promise.all([this.#store.load(now), this.#watches.load(now)]);
    await this.check();
    if (this.#watches.keys().size > 0) this.#soon();
  }

  /** Resolves once a read already running, and the claims' and the
      watches' writes on their way, are done. */
  async written(): Promise<void> {
    await this.schedule.settled();
    await Promise.all([this.#store.written(), this.#watches.written()]);
  }

  /** The app is there: what the watches kept and did not tell yet is
      told. */
  ready(): void {
    this.#watches.ready();
  }

  /** What came of a line told to a session. */
  outcome(sent: string, session: string, outcome: string): void {
    this.#watches.told(sent, session, outcome);
  }

  /**
   * Starts a session's watch on a pull request: the one `pr` names, by
   * its number, as owner/repo#number, host/owner/repo#number or by its
   * address, or the session's only open one. A watch the session has
   * already is given the new instructions. The pull request is claimed
   * for the session when no other has it, and read at once.
   */
  async watchPull(
    id: string,
    project: string,
    pr: unknown,
    instructions: string | null,
    by: By,
  ): Promise<PullRef> {
    const named = this.#resolve(id, pr);
    const chosen = "host" in named ? null : await this.#placed(id, named);
    const ref = chosen ?? (named as PullRef);
    const key = pullKey(ref);
    const known =
      this.#pulls.get(key) ?? (await this.#look(ref, chosen !== null));
    if (known.state !== "OPEN") {
      const what = known.state === "MERGED" ? "merged" : "closed";
      throw new Error(
        `#${ref.number} in ${repoOf(ref)} is ${what}, so there is nothing to watch.`,
      );
    }
    const now = this.#clock.now();
    this.#watches.start(id, project, ref, instructions, by, now);
    // One a session it started has stays theirs.
    const world = this.#world(now);
    const theirs =
      fromStarted(world, id).some((one) => one.key === key) ||
      owners(world, key).some((other) => other !== id);
    if (!theirs && this.#store.claim(id, key, now, false)) {
      void this.#store.save().catch(() => undefined);
    }
    this.#send(this.#world(now));
    void this.schedule.now();
    return ref;
  }

  /** Reads a pull request not read yet, so a watch starts only on one
      GitHub has: otherwise what gh said is the refusal. When the plugin
      chose the host, the refusal says which and how to name another. */
  async #look(ref: PullRef, chosen: boolean): Promise<Pull> {
    const tag = `#${ref.number} in ${repoOf(ref)}`;
    const refused = (why: string): Error => {
      const said = /[.!?]$/.test(why.trim()) ? why.trim() : `${why.trim()}.`;
      const where = chosen
        ? ` It was looked for on ${ref.host}; name another as host/owner/repo#${ref.number} or by its address.`
        : "";
      return new Error(
        `Could not watch ${tag}: ${said} Nothing is watched.${where}`,
      );
    };
    let answer: Awaited<ReturnType<typeof readRepo>>;
    try {
      answer = await readRepo(this.#gh, {
        host: ref.host,
        owner: ref.owner,
        name: ref.name,
        numbers: [ref.number],
        branches: [],
      });
    } catch (error) {
      throw refused(
        `gh said ${error instanceof Error ? error.message : String(error)}.`,
      );
    }
    if ("gone" in answer) {
      throw refused(
        answer.said === ""
          ? `${ref.host} cannot find ${ref.owner}/${ref.name}.`
          : `gh said ${answer.said}`,
      );
    }
    if ("trouble" in answer) throw refused(lookTrouble(answer.trouble));
    const pull = answer.pulls.get(pullKey(ref));
    if (pull === undefined) {
      throw refused(
        answer.said === ""
          ? `${ref.host} has no such pull request.`
          : `gh said ${answer.said}`,
      );
    }
    return pull;
  }

  /** Ends a session's watch on the pull request `pr` names, or on the one
      it watches. */
  unwatchPull(id: string, pr: unknown): PullRef {
    let key: string;
    let ref: PullRef;
    if (pr === undefined || pr === null || pr === "") {
      const watched = this.#watches.watched(id);
      const [only] = watched;
      if (only === undefined) {
        throw new Error("This session watches no pull request.");
      }
      if (watched.length > 1) {
        throw new Error(
          `This session watches ${listed(watched.map(([, kept]) => `#${kept.ref.number} in ${repoOf(kept.ref)}`))}. Name the one to stop with pr.`,
        );
      }
      [key, { ref }] = only;
    } else {
      const named = this.#resolve(id, pr, true);
      // Only what is watched can be stopped, so no checkout is asked.
      ref =
        "host" in named
          ? named
          : { host: "github.com", ...named.repo!, number: named.number };
      key = pullKey(ref);
    }
    this.unwatch(id, key);
    return ref;
  }

  /** Ends a session's watch on a pull request its fold shows. */
  unwatch(id: string | null, key: string | null): void {
    if (id === null || key === null || !this.#watches.stop(id, key)) {
      throw new Error("that pull request is not watched");
    }
    this.#send(this.#world(this.#clock.now()));
  }

  /** The session's watch on a pull request, while there is one. */
  watchOf(id: string | null, key: string | null): boolean {
    return id !== null && key !== null && this.#watches.of(id, key) !== null;
  }

  /** The pull request a tool's `pr` names for a session, without its host
      when neither `pr` nor the pull requests its fold shows say it. The
      session's own are looked at first, then those of the sessions it
      started. */
  #resolve(id: string, pr: unknown, watched = false): PullRef | Unplaced {
    const view = this.viewOf(id);
    const tiers: (PullRef & { state?: string })[][] = watched
      ? [this.#watches.watched(id).map(([, kept]) => kept.ref)]
      : [
          view.lines.map((line) => line.pull),
          (view.started ?? []).map((line) => line.pull),
        ];
    const mine = tiers.flat();
    const named = (ref: PullRef): string => `#${ref.number} in ${repoOf(ref)}`;
    if (isRef(pr)) return pr;
    if (pr === undefined || pr === null || pr === "") {
      for (const tier of tiers) {
        const open = tier.filter((pull) => pull.state === "OPEN");
        const [only] = open;
        if (only === undefined) continue;
        if (open.length === 1) return only;
        throw new Error(
          `This session has ${open.length} open pull requests, ${listed(open.map(named))}. Name one with pr.`,
        );
      }
      throw new Error(
        "This session has no open pull request. Name one with pr: its number, owner/repo#number or its address.",
      );
    }
    const text = String(pr).trim();
    const number = /^#?(\d+)$/.exec(text);
    if (number !== null) {
      const n = Number(number[1]);
      for (const tier of tiers) {
        const found = tier.filter((ref) => ref.number === n);
        const [only] = found;
        if (only === undefined) continue;
        if (found.length === 1) return only;
        throw new Error(
          `#${n} could be ${listed(found.map(named))}. Name it as owner/repo#${n} or host/owner/repo#${n}.`,
        );
      }
      if (!watched) return { number: n, repo: null };
      throw new Error(
        `This session has no #${n}. Name it as owner/repo#${n} or by its address.`,
      );
    }
    const address = pullOfUrl(text);
    if (address !== null) return address;
    const short =
      /^(?:([A-Za-z0-9.-]+)\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/.exec(
        text,
      );
    if (short !== null) {
      const [, host, owner = "", name = "", n = "0"] = short;
      const number = Number(n);
      if (host !== undefined) {
        return { host: host.toLowerCase(), owner, name, number };
      }
      // A repository the session's pull requests are in names its host.
      const same = mine.find(
        (one) =>
          one.owner.toLowerCase() === owner.toLowerCase() &&
          one.name.toLowerCase() === name.toLowerCase(),
      );
      return same === undefined
        ? { repo: { owner, name }, number }
        : { host: same.host, owner, name, number };
    }
    throw new Error(
      `${text} names no pull request. Give its number, owner/repo#number, host/owner/repo#number or its address.`,
    );
  }

  /**
   * Where a pull request named without its host is. owner/repo#number is on
   * the host of the session's checkout, else the only host gh is signed in
   * to, else github.com. A number alone is in the checkout's base
   * repository, the one its pull requests are opened in.
   */
  async #placed(id: string, named: Unplaced): Promise<PullRef> {
    const { number, repo } = named;
    const cwd = this.#sessions.get(id)?.cwd;
    let place: Place | null = null;
    try {
      if (cwd !== undefined) place = await this.#place(cwd);
    } catch (error) {
      const tag =
        repo === null ? `#${number}` : `${repo.owner}/${repo.name}#${number}`;
      throw new Error(
        `Could not watch ${tag}: could not read the git remotes in ${cwd}: ${(error as Error).message}. Nothing is watched. Try again, or name it as host/owner/repo#${number} or by its address.`,
        { cause: error },
      );
    }
    if (repo === null) {
      if (place !== null) return { ...place.base, number };
      throw new Error(
        `This session has no #${number}, and its folder names no repository. Name it as owner/repo#${number}, host/owner/repo#${number} or by its address.`,
      );
    }
    if (place !== null) {
      const key = repoKey({ host: "", ...repo });
      const remote = place.remotes.find(
        (one) => repoKey({ ...one, host: "" }) === key,
      );
      return { host: (remote ?? place.base).host, ...repo, number };
    }
    const signed = await this.#signedIn(this.#clock.now());
    const [only] = signed;
    const host = only !== undefined && signed.size === 1 ? only : "github.com";
    return { host, ...repo, number };
  }

  /** Looks for gh and a sign-in: one `gh auth status`, which is also what
      the hosts gh is signed in to are read from. A check that cannot tell,
      because gh did not answer in time or said something else, finds
      nothing lacking. */
  async check(): Promise<void> {
    this.#need = await this.#probe();
  }

  async #probe(): Promise<Need | null> {
    let run: Run | null;
    try {
      run = await within(
        CHECK_MS,
        this.#gh(["auth", "status", "--json", "hosts"]),
      );
    } catch (error) {
      return error instanceof Missing ? "missing" : null;
    }
    if (run === null) return null;
    const hosts = hostsOf(run.stdout);
    if (hosts === null) return saysSignedOut(run) ? "signed-out" : null;
    if (Object.values(hosts).every(failing)) return "signed-out";
    this.#hosts = new Set(Object.keys(hosts).map((host) => host.toLowerCase()));
    this.#hostsAt = this.#clock.now();
    return null;
  }

  /** Stops the timers. */
  stop(): void {
    this.#settle?.();
    this.#settle = null;
    this.schedule.stop();
    this.#watches.close();
  }

  /** A session started, or changed, and is running. */
  told(session: Session): void {
    const before = this.#sessions.get(session.id);
    this.#sessions.set(session.id, session);
    this.#watches.back(session.id);
    if (this.#linked(session)) {
      this.#send(this.#world(this.#clock.now()));
      this.#soon();
    }
    if (before === undefined || before.cwd !== session.cwd) {
      this.#places.delete(session.cwd);
    }
    if (
      before === undefined ||
      before.cwd !== session.cwd ||
      before.worktree !== session.worktree ||
      before.branch !== session.branch
    ) {
      this.#soon();
    }
  }

  /** A session ended: its fold and mark went with it, and its pull
      requests are read and told of only for a running session up the
      chain of those that started it. */
  ended(id: string, last: Session | null = null): void {
    const linked = last !== null && this.#linked(last);
    const was = this.#sessions.delete(id);
    this.#folds.delete(id);
    this.#marks.delete(id);
    if (was || linked) this.#send(this.#world(this.#clock.now()));
    if (linked) this.#soon();
  }

  /**
   * Keeps which session started this one, and its name and branch. The
   * sessions a session started follow it when it goes on under a new id:
   * when the app says it continues another, and when one it started is
   * told with it as the starter in place of one no longer running.
   * Answers whether anything kept changed.
   */
  #linked(session: Session): boolean {
    const before = this.#store.links().get(session.id)?.by ?? null;
    let changed = this.#store.link(
      session.id,
      session.startedBy,
      session.name,
      session.branch,
      this.#clock.now(),
    );
    const after = this.#store.links().get(session.id)?.by ?? null;
    if (
      before !== null &&
      after !== null &&
      before !== after &&
      !this.#sessions.has(before) &&
      this.#store.follow(before, after)
    ) {
      changed = true;
    }
    const from = session.continues ?? null;
    if (from !== null && this.#store.follow(from, session.id)) changed = true;
    if (changed) void this.#store.save().catch(() => undefined);
    return changed;
  }

  /**
   * A command a session ran that makes, merges, closes or readies a pull
   * request. Only a `gh pr create` that went well claims one: the one its
   * output names, or, when the output was held back, the one gh finds for
   * the branch it pushed, if that was made a moment ago and no other
   * session has it. Then everything is read again.
   */
  async heard(heard: Heard): Promise<void> {
    const words = wordsOf(heard.command);
    if (words === null) return;
    if (!this.#sessions.has(heard.session)) {
      this.#sessions.set(heard.session, {
        id: heard.session,
        project: heard.project,
        cwd: heard.cwd,
        worktree: false,
        branch: null,
        startedBy: null,
        name: null,
      });
    }
    if (words.verb === "create" && heard.ok) await this.#made(heard, words);
    this.#places.delete(heard.cwd);
    await this.schedule.now();
  }

  /** Reads everything again at once, asking gh again which hosts it is
      signed in to, and reading a rate-limited host and a repository GitHub
      could not find too. */
  async refresh(): Promise<void> {
    this.#hosts = null;
    await this.check();
    this.#hostTries = 0;
    this.#paused.clear();
    this.#gone.clear();
    this.#places.clear();
    await this.schedule.now();
  }

  /** What a session's fold shows. */
  viewOf(id: string | null): View {
    if (id === null) return { ...NOTHING, need: this.#need };
    return this.#view(this.#world(this.#clock.now()), id);
  }

  /** The pull requests a session's fold shows, its own and those of the
      sessions it started. */
  shown(id: string | null): Line[] {
    const view = this.viewOf(id);
    return [...view.lines, ...(view.started ?? [])];
  }

  /** The web address of a pull request a session's fold shows. */
  urlOf(id: string | null, key: string | null): string {
    return this.#lineOf(id, key).pull.url;
  }

  /** Merges a pull request a session's fold shows, with the repository's
      method, as long as its head is still the one that was read. */
  async merge(id: string | null, key: string | null): Promise<void> {
    const line = this.#lineOf(id, key);
    if (line.merge === null) {
      throw new Error(`#${line.pull.number} cannot be merged as it is`);
    }
    const { pull } = line;
    let run;
    try {
      run = await this.#gh(
        [
          "pr",
          "merge",
          pull.url,
          `--${line.merge}`,
          "--match-head-commit",
          pull.headOid,
        ],
        { cwd: tmpdir(), host: pull.host },
      );
    } catch (error) {
      if (error instanceof Missing) {
        throw new Error("gh is not on the PATH", { cause: error });
      }
      throw error;
    } finally {
      void this.schedule.now();
    }
    if (run.code !== 0) throw new Error(said(run));
  }

  #lineOf(id: string | null, key: string | null): Line {
    const line = this.shown(id).find((one) => one.pull.key === key);
    if (line === undefined) {
      throw new Error("that pull request is no longer shown");
    }
    return line;
  }

  /** Reads in a moment, once the news that came with this has come. */
  #soon(): void {
    if (this.#settle !== null) return;
    this.#settle = this.#clock.after(SETTLE_MS, () => {
      this.#settle = null;
      void this.schedule.now();
    });
  }

  /** Claims the pull request a `gh pr create` that went well made. One
      its output names is the session's even when another had it; one
      found by looking only when nobody has it. */
  async #made(heard: Heard, words: Words): Promise<void> {
    let ref: PullRef | null;
    let take: boolean;
    if (heard.output !== null) {
      if (EXISTS.test(heard.output)) return;
      ref = pullUrls(heard.output).at(-1) ?? null;
      take = true;
    } else {
      ref = await this.#lookedUp(heard, words);
      take = false;
    }
    if (ref === null) return;
    const now = this.#clock.now();
    const key = pullKey(ref);
    // gh just saw the repository it made the pull request in.
    this.#gone.delete(repoKey(ref));
    if (!take) {
      const others = owners(this.#world(now), key);
      if (others.some((id) => id !== heard.session)) return;
    }
    if (this.#store.claim(heard.session, key, now, take)) {
      await this.#store.save().catch(() => undefined);
    }
  }

  /** The pull request gh finds where a command ran for the branch it
      pushed, when it was made within MADE_MS. */
  async #lookedUp(heard: Heard, words: Words): Promise<PullRef | null> {
    const args = ["pr", "view"];
    if (words.head !== null) args.push(words.head);
    if (words.repo !== null) args.push("--repo", words.repo);
    args.push("--json", "url,createdAt");
    let found: { url?: unknown; createdAt?: unknown };
    try {
      const run = await this.#gh(args, { cwd: heard.cwd });
      if (run.code !== 0) return null;
      found = JSON.parse(run.stdout) as typeof found;
    } catch {
      return null;
    }
    if (typeof found.url !== "string" || typeof found.createdAt !== "string") {
      return null;
    }
    const made = Date.parse(found.createdAt);
    if (Number.isNaN(made) || this.#clock.now() - made > MADE_MS) return null;
    return pullOfUrl(found.url);
  }

  #world(now: number): World {
    return {
      sessions: this.#sessions,
      claims: this.#store.claims(),
      places: this.#places,
      pulls: this.#pulls,
      branches: this.#branches,
      links: this.#store.links(),
      now,
    };
  }

  /** One read of everything wanted, one call per repository, leaving out
      the hosts that are rate limited. */
  async #read(): Promise<Outcome> {
    let now = this.#clock.now();
    await this.#placeAll();
    const want = wanted(this.#world(now));
    const watched = this.#watches.keys();
    const refs = new Map(want.refs.map((ref) => [pullKey(ref), ref]));
    for (const [key, ref] of watched) if (!refs.has(key)) refs.set(key, ref);
    const claimed = new Set([...refs.values()].map((ref) => ref.host));
    const branches = [];
    let signed: ReadonlySet<string> | null = null;
    let unsigned = false;
    const asked = this.#hostAsks;
    for (const one of want.branches) {
      const host = one.repo.host;
      if (!obvious(host) && !claimed.has(host)) {
        signed ??= await this.#signedIn(now);
        if (!signed.has(host)) {
          unsigned = true;
          continue;
        }
      }
      branches.push(one);
    }
    if (!unsigned) this.#hostTries = 0;
    else if (this.#hostAsks > asked) this.#hostTries += 1;

    const troubles = new Map<string, Trouble>();
    const asks: Ask[] = [];
    for (const ask of asksOf([...refs.values()], branches)) {
      const gone = this.#gone.get(repoKey(ask));
      if (gone !== undefined) {
        troubles.set(repoKey(ask), gone);
        continue;
      }
      const until = this.#paused.until(ask.host, now);
      if (until !== null) {
        troubles.set(repoKey(ask), { kind: "limited", host: ask.host, until });
      } else {
        if (!this.#withoutQueue.has(ask.host)) {
          for (const number of ask.numbers) {
            const watch = watched.get(pullKey({ ...ask, number }));
            if (watch === undefined) continue;
            ask.queueFrom ??= new Map();
            ask.queueFrom.set(number, watch.queueFrom);
          }
        }
        asks.push(ask);
      }
    }
    const answers = await Promise.all(
      asks.map((ask) =>
        readRepo(this.#gh, ask, this.#withoutQueue).catch(
          (error: unknown): { trouble: Trouble } => ({
            trouble: {
              kind: "failed",
              host: ask.host,
              text: error instanceof Error ? error.message : String(error),
            },
          }),
        ),
      ),
    );
    now = this.#clock.now();

    let changed = false;
    let saving = false;
    const fresh: Pull[] = [];
    const limited = new Set<string>();
    const fine = new Set<string>();
    answers.forEach((answer, at) => {
      const ask = asks[at] as Ask;
      if ("gone" in answer) {
        const trouble: Trouble = {
          kind: "gone",
          host: ask.host,
          repo: `${ask.owner}/${ask.name}`,
        };
        this.#lose(ask);
        this.#gone.set(repoKey(ask), trouble);
        troubles.set(repoKey(ask), trouble);
        return;
      }
      if ("trouble" in answer) {
        const trouble = answer.trouble;
        if (trouble.kind === "limited") {
          limited.add(ask.host);
          const until = this.#paused.pause(ask.host, trouble.until, now);
          troubles.set(repoKey(ask), { ...trouble, until });
        } else {
          troubles.set(repoKey(ask), trouble);
        }
        return;
      }
      this.#take(answer);
      for (const pull of answer.pulls.values()) {
        const had = this.#pulls.get(pull.key);
        if (had === undefined || JSON.stringify(had) !== JSON.stringify(pull)) {
          changed = true;
        }
        if (had !== undefined && had.headOid !== pull.headOid) {
          this.#moved.set(pull.key, now);
        }
        this.#pulls.set(pull.key, pull);
        fresh.push(pull);
        const closed = pull.state === "OPEN" ? null : (pull.closedAt ?? now);
        if (this.#store.closed(pull.key, closed)) saving = true;
      }
      if (answer.rate !== null && answer.rate.remaining < LOW_RATE) {
        limited.add(ask.host);
        this.#paused.pause(ask.host, answer.rate.resetAt, now);
      } else {
        fine.add(ask.host);
      }
    });
    for (const host of fine) {
      if (!limited.has(host)) this.#paused.lift(host);
    }
    this.#troubles = troubles;

    // A running session in a pull request's own worktree takes it, while
    // it is still shown, from a session that ended, as one that goes on
    // from another under a new id does. A session another started keeps what its branch found, so the
    // starter still shows it once that session has ended.
    const found = this.#world(now);
    for (const id of this.#sessions.keys()) {
      const claims = found.claims.get(id) ?? [];
      for (const key of onBranch(found, id)) {
        if (claims.includes(key) || !this.#pulls.has(key)) continue;
        if (!current(found, key)) continue;
        const claimer = claimerOf(found, key);
        if (claimer === null && !found.links.has(id)) continue;
        if (claimer !== null && this.#sessions.has(claimer)) continue;
        if (this.#store.claim(id, key, now, true)) saving = true;
      }
    }

    const world = this.#world(now);
    this.#tell(world, fresh);
    for (const pull of fresh) {
      if (!watched.has(pull.key)) continue;
      this.#watches.read(pull, this.#viewers.get(pull.host) ?? null);
    }
    this.#prune(world, [...refs.values()], branches);
    for (const id of this.#sessions.keys()) this.#store.seen(id, now);
    this.#store.prune(now);
    this.#watches.prune(now, this.#sessions.keys());
    if (saving) await this.#store.save().catch(() => undefined);
    if (this.#send(this.#world(now))) changed = true;

    // A paused host is read again when its pause ends, and a branch on a
    // host gh is not signed in to is looked for again once what gh said
    // of its hosts no longer holds, until gh was asked HOST_TRIES times.
    const wakes = this.#paused.ends(now);
    if (unsigned && this.#hostTries < HOST_TRIES) {
      wakes.push((this.#hosts === null ? now : this.#hostsAt) + HOSTS_MS);
    }
    const wake = wakes.length === 0 ? null : Math.min(...wakes);
    return {
      watching: this.#watching(world, troubles),
      changed,
      wake,
      most: this.#most(now),
    };
  }

  /** How long the next read may wait while a session watches an open
      pull request: a minute, and half that for a while after its head
      moved. */
  #most(now: number): number | null {
    let most: number | null = null;
    for (const key of this.#watches.keys().keys()) {
      const pull = this.#pulls.get(key);
      if (pull !== undefined && pull.state !== "OPEN") continue;
      const moved = this.#moved.get(key);
      const wait =
        moved !== undefined && now - moved < PUSHED_FOR_MS
          ? PUSHED_MS
          : WATCHED_MS;
      most = most === null ? wait : Math.min(most, wait);
    }
    return most;
  }

  /** Lets go of everything read from a repository GitHub could not find.
      What sessions claimed in it stays theirs. */
  #lose(ask: Ask): void {
    const repo = repoKey(ask);
    for (const key of [...this.#pulls.keys()]) {
      if (!key.startsWith(`${repo}#`)) continue;
      this.#pulls.delete(key);
      this.#seen.delete(key);
    }
    for (const branch of ask.branches) {
      this.#branches.delete(branchKey(ask, branch));
    }
  }

  /** Takes in what a repository answered besides its pull requests. */
  #take(read: Read): void {
    this.#rights.set(repoKey(read.repo), read.rights);
    this.#viewers.set(read.repo.host, read.viewer);
    for (const [branch, keys] of read.branches) {
      this.#branches.set(branchKey(read.repo, branch), keys);
    }
  }

  /** Reads the repository of every made worktree's folder not read yet. */
  async #placeAll(): Promise<void> {
    const folders = new Set<string>();
    for (const session of this.#sessions.values()) {
      if (!session.worktree || session.branch === null) continue;
      if (!this.#places.has(session.cwd)) folders.add(session.cwd);
    }
    const unread = new Map<string, string>();
    await Promise.all(
      [...folders].map((cwd) =>
        this.#place(cwd).catch((error: unknown) => {
          unread.set(cwd, (error as Error).message);
        }),
      ),
    );
    this.#unread = unread;
  }

  /** The repository a folder is a checkout of, read once. A read that
      fails is not kept, so the folder is asked again. */
  async #place(cwd: string): Promise<Place | null> {
    let place = this.#places.get(cwd);
    if (place === undefined) {
      place = placeOf(await this.#remotes(cwd));
      this.#places.set(cwd, place);
      this.#unread.delete(cwd);
    }
    return place;
  }

  /**
   * The hosts gh says it is signed in to, which is where a branch on a
   * host other than github.com, GitHub's own hosted enterprises and the
   * hosts of claimed pull requests is looked up, so a folder whose remote
   * is elsewhere is never asked of GitHub. What gh said holds for
   * HOSTS_MS; when it could not say, it is asked again on the next read.
   * Once it was asked HOST_TRIES times and a wanted branch was on a host it
   * did not list, what it said last holds until Refresh.
   */
  async #signedIn(now: number): Promise<ReadonlySet<string>> {
    if (this.#hosts !== null && now - this.#hostsAt < HOSTS_MS) {
      return this.#hosts;
    }
    if (this.#hostTries >= HOST_TRIES) return this.#hosts ?? new Set();
    this.#hostAsks += 1;
    let hosts: unknown;
    try {
      const run = await this.#gh(["auth", "status", "--json", "hosts"]);
      hosts = (JSON.parse(run.stdout) as { hosts?: unknown }).hosts;
    } catch {
      hosts = null;
    }
    if (typeof hosts !== "object" || hosts === null) return new Set();
    this.#hosts = new Set(Object.keys(hosts).map((host) => host.toLowerCase()));
    this.#hostsAt = now;
    return this.#hosts;
  }

  /** Tells each change of a pull request read to the running sessions
      that own it, or to the nearest running one up the chain of those
      that started the session that made it. */
  #tell(world: World, fresh: Pull[]): void {
    for (const pull of fresh) {
      const viewer = this.#viewers.get(pull.host) ?? null;
      const { seen, lines } = notice(this.#seen.get(pull.key), pull, viewer);
      this.#seen.set(pull.key, seen);
      if (lines.length === 0) continue;
      for (const id of toldOf(world, pull.key)) {
        const session = this.#sessions.get(id);
        if (session === undefined) continue;
        // A watched pull request is told in the conversation instead.
        if (this.#watches.of(id, pull.key) !== null) continue;
        for (const line of lines) this.#out.notify(session.project, id, line);
      }
    }
  }

  /** Lets go of the pull requests and branches no longer wanted. */
  #prune(
    world: World,
    refs: PullRef[],
    branches: { repo: Repo; branch: string }[],
  ): void {
    const keep = new Set(refs.map(pullKey));
    const looked = new Set(
      branches.map((one) => branchKey(one.repo, one.branch)),
    );
    for (const key of [...this.#branches.keys()]) {
      if (!looked.has(key)) this.#branches.delete(key);
    }
    for (const keys of this.#branches.values()) {
      for (const key of keys) keep.add(key);
    }
    for (const id of this.#sessions.keys()) {
      for (const key of owned(world, id)) keep.add(key);
      for (const { key } of fromStarted(world, id)) keep.add(key);
    }
    for (const key of [...this.#pulls.keys()]) {
      if (keep.has(key)) continue;
      this.#pulls.delete(key);
      this.#seen.delete(key);
      this.#moved.delete(key);
    }
  }

  /** Whether an open pull request is shown, or a repository or a folder's
      remotes failed to read in a way a later read may get past. */
  #watching(world: World, troubles: Map<string, Trouble>): boolean {
    if (this.#unread.size > 0) return true;
    for (const trouble of troubles.values()) {
      if (trouble.kind === "failed") return true;
    }
    for (const key of this.#watches.keys().keys()) {
      const state = this.#pulls.get(key)?.state;
      if (state !== "MERGED" && state !== "CLOSED") return true;
    }
    for (const id of this.#sessions.keys()) {
      const keys = [
        ...owned(world, id),
        ...fromStarted(world, id).map((one) => one.key),
      ];
      for (const key of keys) {
        if (this.#pulls.get(key)?.state === "OPEN") return true;
      }
    }
    return false;
  }

  /** Sends the folds and marks that changed, and answers whether any
      did. */
  #send(world: World): boolean {
    let changed = false;
    for (const [id, session] of this.#sessions) {
      const view = this.#view(world, id);
      const fold = JSON.stringify([
        rowsOf(view),
        detailOf(view),
        headerOf(view),
        startedRowsOf(view),
      ]);
      if (fold !== (this.#folds.get(id) ?? EMPTY)) {
        this.#folds.set(id, fold);
        this.#out.fold(session.project, id);
        changed = true;
      }
      const sign = this.#signOf(id, view);
      const mark = JSON.stringify(sign);
      if (mark !== (this.#marks.get(id) ?? "null")) {
        this.#marks.set(id, mark);
        this.#out.mark(session.project, id, sign);
        changed = true;
      }
    }
    return changed;
  }

  /** A session's mark: nothing while it watches a pull request, since it
      is told and acts, but for the tally of an open pull request it does
      not watch when that one has failed. Without a watch, the tally of
      its pull requests and those of the sessions it started. */
  #signOf(id: string, view: View): Tally | null {
    if (this.#watches.watched(id).length === 0) {
      return tallyOf(
        view.lines.map((line) => line.pull),
        (view.started ?? []).map((line) => line.pull),
      );
    }
    const other = tallyOf(
      view.lines.filter((line) => !line.watch).map((line) => line.pull),
      (view.started ?? [])
        .filter((line) => !line.watch)
        .map((line) => line.pull),
    );
    return other?.state === "failed" ? other : null;
  }

  #view(world: World, id: string): View {
    const keys = owned(world, id);
    const lines: Line[] = [];
    for (const key of keys) {
      const line = this.#line(id, key);
      if (line !== null) lines.push(line);
    }
    lines.sort(openFirst);
    const theirs = fromStarted(world, id);
    const started: Started[] = [];
    const makers = new Map<string, Started[]>();
    for (const { key, by } of theirs) {
      const line = this.#line(id, key);
      if (line === null) continue;
      const link = world.links.get(by);
      const starter = link?.by ?? id;
      const one: Started = {
        ...line,
        by: {
          name: world.sessions.get(by)?.name ?? link?.name ?? null,
          branch: world.sessions.get(by)?.branch ?? link?.branch ?? null,
          ended: !world.sessions.has(by),
          through: starter === id ? null : this.#nameOf(world, starter),
        },
      };
      const list = makers.get(by) ?? [];
      list.push(one);
      makers.set(by, list);
    }
    for (const list of makers.values()) {
      started.push(
        ...list.sort(
          (a, b) => openFirst(a, b) || a.pull.number - b.pull.number,
        ),
      );
    }
    return {
      lines,
      started,
      trouble: this.#troubleOf(world, id, [
        ...keys,
        ...theirs.map((one) => one.key),
      ]),
      need: null,
    };
  }

  /** How a session is named on a row: its name, else its branch. */
  #nameOf(world: World, id: string): string {
    const session = world.sessions.get(id);
    const link = world.links.get(id);
    return makerName({
      name: session?.name ?? link?.name ?? null,
      branch: session?.branch ?? link?.branch ?? null,
    });
  }

  /** A pull request as a session's fold shows it, with the session's
      watch on it, or null before it was read. */
  #line(id: string, key: string): Line | null {
    const pull = this.#pulls.get(key);
    if (pull === undefined) return null;
    const kept = this.#watches.of(id, key);
    return {
      pull,
      merge: this.#mergeOf(pull),
      watch:
        kept === null
          ? null
          : {
              since: kept.since,
              by: kept.by,
              instructions: kept.instructions,
            },
    };
  }

  #mergeOf(pull: Pull): Line["merge"] {
    if (!readyToMerge(pull)) return null;
    const rights = this.#rights.get(repoKey(pull));
    if (rights === undefined || !MERGERS.has(rights.permission ?? "")) {
      return null;
    }
    return rights.method;
  }

  /** What stood in the way of reading the repositories a session's pull
      requests, or its made worktree's branch, are in. */
  #troubleOf(world: World, id: string, keys: string[]): Trouble | null {
    const repos = new Set<string>();
    for (const key of keys) {
      const ref = refOfKey(key);
      if (ref !== null) repos.add(repoKey(ref));
    }
    const session = world.sessions.get(id);
    if (session?.worktree === true && session.branch !== null) {
      const text = this.#unread.get(session.cwd);
      if (text !== undefined) {
        return { kind: "unread", folder: session.cwd, text };
      }
      const place = world.places.get(session.cwd);
      if (place !== undefined && place !== null) {
        repos.add(repoKey(place.base));
      }
    }
    for (const repo of repos) {
      const trouble = this.#troubles.get(repo);
      if (trouble !== undefined) return trouble;
    }
    return null;
  }
}

/** Orders open pull requests before merged and closed ones. */
function openFirst(a: Line, b: Line): number {
  return Number(a.pull.state !== "OPEN") - Number(b.pull.state !== "OPEN");
}

/** Whether a value is a pull request's place already. */
function isRef(value: unknown): value is PullRef {
  if (typeof value !== "object" || value === null) return false;
  const ref = value as Record<string, unknown>;
  return (
    typeof ref.host === "string" &&
    typeof ref.owner === "string" &&
    typeof ref.name === "string" &&
    typeof ref.number === "number"
  );
}

/** How long a check waits for gh before it tells nothing. */
export const CHECK_MS = 10_000;

/** What a promise answers, or null when it has not within `ms`. */
async function within<T>(ms: number, work: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), ms);
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The hosts in what `gh auth status --json hosts` printed, or null when
    it printed something else. */
function hostsOf(stdout: string): Record<string, unknown> | null {
  try {
    const { hosts } = JSON.parse(stdout) as { hosts?: unknown };
    return typeof hosts === "object" && hosts !== null
      ? (hosts as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Whether every account of a host has a token gh found invalid. */
function failing(accounts: unknown): boolean {
  return (
    Array.isArray(accounts) &&
    accounts.length > 0 &&
    accounts.every(
      (one) => (one as { state?: unknown } | null)?.state === "error",
    )
  );
}

/** What an empty fold was sent as, which is what a fold never sent is. */
const EMPTY = JSON.stringify([[], null, [], []]);

/** What stood in the way of reading a pull request to watch. */
function lookTrouble(trouble: Trouble): string {
  switch (trouble.kind) {
    case "unread":
      return `${trouble.text}.`;
    case "missing":
      return "gh is not on the PATH.";
    case "signed-out":
      return `gh is not signed in to ${trouble.host}.`;
    case "limited":
      return `gh is rate limited on ${trouble.host}.`;
    case "failed":
      return `gh said ${trouble.text}`;
    case "gone":
      return `${trouble.host} cannot find ${trouble.repo}.`;
  }
}
