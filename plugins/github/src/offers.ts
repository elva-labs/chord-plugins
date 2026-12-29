/**
 * The reviews asked of the user, and the review sessions the plugin offers
 * to start for them. The hosts of the open projects' repositories are
 * searched on a timer of their own; a review asked since the last look is
 * told once, and each project's page is sent what it shows. A review starts
 * only through the app's card, in the project whose page asked when its
 * repository is the pull request's and in the first such project when it
 * is not, and a review asked again goes to the session that did the first
 * one. While a start or a line for a pull request waits on its answer,
 * another click on it does nothing. gh, git, the clock and the app are all
 * handed in, so a test can stand in for each. A project's page is sent
 * every review asked and, once it has been opened, the user's own open
 * pull requests, with the repositories each of the project's sessions
 * chose to see. Until a session chooses, it sees the project's repository
 * and every repository it opened a pull request in, and that choice is
 * what its fold counts too.
 */

import type { StartOptions } from "@elva-labs/workbench-plugin";
import { repoKey, type Repo } from "./address.js";
import { timeOf } from "./app.js";
import type { Gh, Trouble } from "./gh.js";
import type { Chosen } from "./chosen.js";
import { readMine, type Mine, type Scope } from "./mine.js";
import type { Pauses } from "./pauses.js";
import { placeOf, type Place, type Remotes } from "./place.js";
import {
  againLine,
  againPrompt,
  askedNote,
  askedNotes,
  REVIEWER,
  reviewName,
  reviewPrompt,
} from "./prompts.js";
import type { Pull } from "./pulls.js";
import { readAsks, type Asked, type Asks } from "./requests.js";
import { keyOfRef, refOf, type Reviews } from "./reviews.js";
import { Schedule, type Clock, type Outcome } from "./schedule.js";
import {
  checksOf,
  reviewsOf,
  stateOf,
  summaryOf,
  type Reviews as ReviewStanding,
  type State,
} from "./standing.js";
import { HOSTS_MS, LOW_RATE, obvious } from "./watch.js";

/** What the offers tell the app. */
export interface OfferOut {
  /** Says a line as the plugin's own notification. */
  notify(project: string, text: string, target: string): void;
  /** Sends a session's fold again. */
  fold(project: string, session: string): void;
  /** Sends a project's page what it shows. */
  data(project: string, data: PageData): void;
  /** Asks, on the app's card, to start a session. */
  start(project: string, answers: string, options: StartOptions): void;
  /** Sends a line to a session the plugin started. */
  send(answers: string, session: string, text: string): void;
  /** Opens a web address. */
  openUrl(project: string, answers: string, url: string): void;
  /** Looks again at what a project is offered in the app's palette. */
  offer(project: string): void;
}

/** What the offers work with. */
export interface OfferNeeds {
  gh: Gh;
  remotes: Remotes;
  clock: Clock;
  pauses: Pauses;
  reviews: Reviews;
  out: OfferOut;
  /** The repositories a session opened pull requests in. */
  owned?: (session: string) => Repo[];
  /** The chips chosen by hand, kept on disk. */
  chosen: Chosen;
}

/** Where a review asked stands. */
export type Standing =
  "requested" | "reviewing" | "ready" | "again" | "again-new" | "none";

/** One review asked, as the page shows it. */
export interface PageRow {
  key: string;
  title: string;
  url: string;
  /** The repository, `owner/name`, with its host when that is not
      github.com. */
  repo: string;
  number: number;
  author: string;
  at: number;
  draft: boolean;
  checks: { failed: number; passed: number; running: number };
  standing: Standing;
  /** The session that reviews it, when it is one of the page's project. */
  session: string | null;
  /** Whether the line last sent for a review asked again was not put to
      the session. */
  refused: boolean;
}

/** One of the user's own open pull requests, as the page shows it. */
export interface MineRow {
  key: string;
  title: string;
  url: string;
  /** Its repository, named as a review asked names its own. */
  repo: string;
  number: number;
  /** The branch it comes from. */
  head: string;
  draft: boolean;
  state: State;
  checks: PageRow["checks"];
  review: { kind: ReviewStanding["kind"]; who: string[] };
  /** What it is waiting on, in a few words. */
  summary: string;
}

/** What stands in the way on one host, in a few words. The host is empty
    for what stands in the way of knowing a folder's host. */
export interface HostTrouble {
  host: string;
  text: string;
}

/** The repositories the page shows, named as its rows name them. None
    shows every repository. */
export interface Chips {
  /** While no session of the project is on screen. */
  none: string[];
  /** For each of the project's sessions, by id. */
  sessions: Record<string, string[]>;
}

/** What a project's page is sent. It holds every repository's rows, and
    the page shows those of the chips of the session on screen. */
export interface PageData {
  updated: number | null;
  troubles: HostTrouble[];
  rows: PageRow[];
  /** The user's own open pull requests, or null while they have not been
      read. */
  mine: MineRow[] | null;
  chips: Chips;
}

/** The longest a notification's target may be, in bytes. */
export const TARGET_MAX = 256;

/** How long the app lets the plugin answer a click, in milliseconds. */
export const ANSWER_MS = 30_000;

/** How long a line sent waits for what came of it, in milliseconds. */
export const SENT_MS = 10 * 60_000;

/** The target of a notification that names no one pull request. */
export const ASKS_TARGET = "asks";

/** A pull request's target on the page. */
export function targetOf(key: string): string {
  const target = `pr/${key}`;
  return Buffer.byteLength(target) <= TARGET_MAX ? target : ASKS_TARGET;
}

/** What came of one host's search, or that it was not made. */
type Read =
  | { host: string; paused: Trouble }
  | { host: string; answer: Asks | { trouble: Trouble } };

/** The user's own pull requests in one repository or on one host, as
    last read. */
interface Own {
  pulls: Pull[] | null;
  trouble: Trouble | null;
}

/** What one host's search left standing. */
interface Host {
  asks: Asked[];
  trouble: Trouble | null;
}

export class Offers {
  readonly #gh: Gh;
  readonly #remotes: Remotes;
  readonly #clock: Clock;
  readonly #pauses: Pauses;
  readonly #reviews: Reviews;
  readonly #out: OfferOut;
  readonly #owned: (session: string) => Repo[];
  /** The open projects, in the order the app told them. */
  readonly #projects: string[] = [];
  readonly #places = new Map<string, Place | null>();
  /** Why git could not list a project's remotes, by project. */
  readonly #unread = new Map<string, string>();
  readonly #hosts = new Map<string, Host>();
  /** The projects whose page has been opened. */
  readonly #opened = new Set<string>();
  readonly #chosen: Chosen;
  /** The user's pull requests, by the key of the repository searched or
      by the host searched whole. */
  readonly #own = new Map<string, Own>();
  /** The hosts looked at once already, whose new asks are told. */
  readonly #looked = new Set<string>();
  /** The running sessions, by id, and their projects. */
  readonly #sessions = new Map<string, string>();
  readonly #folds = new Map<string, string>();
  readonly #pages = new Map<string, string>();
  /** Lines sent for a review asked again, by the id they answer, with
      when they were sent. */
  readonly #sent = new Map<
    string,
    { key: string; project: string; at: number }
  >();
  /** The pull requests a start or a line was asked for, by key, with until
      when that waits on its answer. */
  readonly #pending = new Map<string, number>();
  /** The pull requests whose last line was refused. */
  readonly #refused = new Set<string>();
  #signed: Set<string> | null = null;
  #signedAt = 0;
  /** The call to gh asking for its hosts, while one is on its way. */
  #asking: Promise<void> | null = null;
  /** Whether every project's repository is to be read again. */
  #replace = false;
  #updated: number | null = null;
  readonly schedule: Schedule;

  constructor(needs: OfferNeeds) {
    this.#gh = needs.gh;
    this.#remotes = needs.remotes;
    this.#clock = needs.clock;
    this.#pauses = needs.pauses;
    this.#reviews = needs.reviews;
    this.#out = needs.out;
    this.#owned = needs.owned ?? (() => []);
    this.#chosen = needs.chosen;
    this.schedule = new Schedule(needs.clock, () => this.#read());
  }

  /** Reads the review sessions and the chosen chips kept on disk. */
  async start(): Promise<void> {
    const now = this.#clock.now();
    await Promise.all([
      this.#reviews.load(now),
      this.#chosen.load(now, (repo) => repoOfShown(repo) !== null),
    ]);
  }

  /** Resolves once a read already running, and the reviews' and the
      choices' writes on their way, are done. */
  async written(): Promise<void> {
    await this.schedule.settled();
    await Promise.all([this.#reviews.written(), this.#chosen.written()]);
  }

  /** Stops the timer. */
  stop(): void {
    this.schedule.stop();
  }

  /** A project is open. */
  opened(project: string): Promise<void> {
    if (!this.#projects.includes(project)) this.#projects.push(project);
    this.#places.delete(project);
    return this.schedule.now();
  }

  /** A project closed. */
  closed(project: string): void {
    const at = this.#projects.indexOf(project);
    if (at !== -1) this.#projects.splice(at, 1);
    this.#places.delete(project);
    this.#unread.delete(project);
    this.#pages.delete(project);
    this.#opened.delete(project);
  }

  /** Whether a project's overview is offered: its repository is on a host
      gh is signed in to. */
  async offered(project: string): Promise<boolean> {
    let place = this.#places.get(project);
    if (place === undefined) {
      place = placeOf(await this.#remotes(project).catch(() => ""));
    }
    if (place === null) return false;
    return (await this.#signedIn(this.#now())).has(place.base.host);
  }

  /** A project's page is opened: it is sent what it shows, and the user's
      own pull requests are read at once and from then on. */
  show(project: string): void {
    const first = !this.#opened.has(project);
    this.#opened.add(project);
    this.#pages.delete(project);
    this.#page(project);
    if (first) void this.schedule.now();
  }

  /** Something a session's chips start from may have changed, such as a
      pull request it opened. */
  changed(): void {
    this.#send();
  }

  /** The repositories a session's page shows and its fold counts: those
      chosen by hand, or else the project's repository, while it is on a
      host searched, and every one the session opened a pull request in.
      With no session, the project's page while none of its sessions is on
      screen. None is every repository. */
  chipsOf(project: string, session: string | null): Repo[] {
    const chosen =
      session === null
        ? this.#chosen.ofProject(project)
        : this.#chosen.ofSession(session);
    if (chosen !== null) {
      return chosen
        .map(repoOfShown)
        .filter((repo): repo is Repo => repo !== null);
    }
    const base = this.#places.get(project)?.base;
    const repos = [
      ...(base && this.#hosts.has(base.host) ? [base] : []),
      ...(session === null ? [] : this.#owned(session)),
    ];
    const seen = new Set<string>();
    return repos.filter((repo) => {
      const key = repoKey(repo);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  /** Searches every host again at once, a rate-limited one too, reading
      the projects' remotes and gh's hosts again. The pauses are shared,
      so this lifts a searched host's pause for the pull requests' reads
      as well. */
  refresh(): Promise<void> {
    this.#replace = true;
    this.#signedAt = -Infinity;
    this.#asking = null;
    for (const host of this.#hosts.keys()) this.#pauses.lift(host);
    return this.schedule.now();
  }

  /** A session is running, with the ref the plugin started it with. */
  told(id: string, project: string, ref: string | null): void {
    this.#sessions.set(id, project);
    const key = keyOfRef(ref ?? undefined);
    if (key !== null) {
      this.#pending.delete(key);
      this.#refused.delete(key);
    }
    if (key !== null && this.#reviews.started(key, id, project, this.#now())) {
      void this.#reviews.save().catch(() => undefined);
    }
    if (this.#chosen.seen(id, this.#now())) {
      void this.#chosen.save().catch(() => undefined);
    }
    this.#send();
  }

  /** A session ended or was put away. */
  ended(id: string): void {
    this.#sessions.delete(id);
    this.#folds.delete(id);
    if (this.#reviews.ended(id)) {
      void this.#reviews.save().catch(() => undefined);
    }
    this.#send();
  }

  /** The reviews asked, newest first. */
  asks(): Asked[] {
    return [...this.#hosts.values()]
      .flatMap((host) => host.asks)
      .sort((a, b) => b.at - a.at);
  }

  /** The asks a session's fold counts, while its project is a checkout of
      a repository on a host searched: those in the session's chips, or
      every one when it has none. */
  asksFor(project: string, session: string | null): Asked[] {
    const place = this.#places.get(project);
    if (place === undefined || place === null) return [];
    const searched = [place.base, ...place.remotes].some((repo) =>
      this.#hosts.has(repo.host),
    );
    if (!searched) return [];
    const chips = new Set(this.chipsOf(project, session).map(repoKey));
    const asks = this.asks();
    return chips.size === 0
      ? asks
      : asks.filter((ask) => chips.has(repoKey(ask)));
  }

  /** The review asked of a pull request, by key, or null. */
  askOf(key: string): Asked | null {
    return this.asks().find((ask) => ask.key === key) ?? null;
  }

  /** The pull requests a session reviews that are still asked. */
  reviewedBy(session: string): Asked[] {
    return this.#reviews
      .keysOf(session)
      .map((key) => this.askOf(key))
      .filter((ask): ask is Asked => ask !== null);
  }

  /** The project a pull request's repository is open as, its base first,
      or null. Of the projects that have it alike, `rather` comes first
      when it is one, then the order they were opened in. */
  projectOf(repo: Repo, rather: string | null = null): string | null {
    const key = repoKey(repo);
    const projects =
      rather !== null && this.#projects.includes(rather)
        ? [rather, ...this.#projects.filter((one) => one !== rather)]
        : this.#projects;
    for (const project of projects) {
      const place = this.#places.get(project);
      if (place && repoKey(place.base) === key) return project;
    }
    for (const project of projects) {
      const place = this.#places.get(project);
      if (place?.remotes.some((one) => repoKey(one) === key)) return project;
    }
    return null;
  }

  /** Where a review asked stands. */
  standingOf(ask: Asked): Standing {
    if (this.projectOf(ask) === null) return "none";
    const review = this.#reviews.of(ask.key);
    if (review === null)
      return ask.reviewed === null ? "requested" : "again-new";
    if (ask.reviewed !== null && ask.reviewed > review.at) return "again";
    return review.live ? "reviewing" : "ready";
  }

  /** What a project's page is sent. */
  dataOf(project: string): PageData {
    const sessions: Record<string, string[]> = {};
    for (const [id, of] of this.#sessions) {
      if (of === project) {
        sessions[id] = this.chipsOf(project, id).map(shownAs);
      }
    }
    return {
      updated: this.#updated,
      troubles: this.#troubles(project),
      rows: this.asks().map((ask) => this.#rowOf(ask, project)),
      mine: this.#mine(),
      chips: { none: this.chipsOf(project, null).map(shownAs), sessions },
    };
  }

  /** A message from a project's page, with the id of the click that sent
      it, if it came of one. */
  message(project: string, payload: unknown, id: string | null): void {
    if (typeof payload !== "object" || payload === null) return;
    const { do: verb, key } = payload as { do?: unknown; key?: unknown };
    if (verb === "ready") {
      this.#pages.delete(project);
      this.#page(project);
      return;
    }
    if (verb === "refresh") {
      void this.refresh();
      return;
    }
    if (verb === "chips") {
      this.#choose(project, payload);
      return;
    }
    if (id === null || typeof key !== "string") return;
    if (verb === "open") {
      const url = (this.askOf(key) ?? this.#ownOf(key))?.url;
      if (url !== undefined) this.#out.openUrl(project, id, url);
      return;
    }
    const ask = this.askOf(key);
    if (ask === null) return;
    const now = this.#now();
    this.#forget(now);
    if (this.#pending.has(key)) return;
    const standing = this.standingOf(ask);
    if (verb === "start") {
      if (standing === "requested") this.#start(ask, id, false, project);
      if (standing === "again-new") this.#start(ask, id, true, project);
      return;
    }
    if (verb === "again" && standing === "again") {
      const review = this.#reviews.of(key);
      if (review === null) return;
      this.#sent.set(id, { key, project, at: now });
      try {
        this.#out.send(id, review.session, againLine(ask));
      } catch {
        this.#sent.delete(id);
        return;
      }
      this.#pending.set(key, now + ANSWER_MS);
      if (this.#refused.delete(key)) this.#send();
    }
  }

  /** What came of a line sent for a review asked again: the session has
      it, or a new session is offered in its place. */
  sent(id: string, outcome: "delivered" | "gone" | "refused"): void {
    this.#forget(this.#now());
    const sent = this.#sent.get(id);
    if (sent === undefined) return;
    this.#sent.delete(id);
    this.#pending.delete(sent.key);
    if (outcome === "refused") {
      this.#refused.add(sent.key);
      this.#send();
      return;
    }
    this.#refused.delete(sent.key);
    if (outcome === "delivered") {
      this.#reviews.given(sent.key, this.#now());
    } else {
      this.#reviews.drop(sent.key);
      const ask = this.askOf(sent.key);
      if (ask !== null) this.#start(ask, id, true, sent.project);
    }
    void this.#reviews.save().catch(() => undefined);
    this.#send();
  }

  /** Keeps the repositories a page chose for the session on screen, or
      for the project while none of its sessions is. A session not of the
      project, or a list that does not name repositories, is ignored. */
  #choose(project: string, payload: object): void {
    const { session, repos } = payload as {
      session?: unknown;
      repos?: unknown;
    };
    if (session !== null && typeof session !== "string") return;
    if (session !== null && this.#sessions.get(session) !== project) return;
    if (!Array.isArray(repos) || repos.length > CHIPS_MAX) return;
    const chosen: Repo[] = [];
    for (const one of repos) {
      const repo = typeof one === "string" ? repoOfShown(one) : null;
      if (repo === null) return;
      if (!chosen.some((had) => repoKey(had) === repoKey(repo))) {
        chosen.push(repo);
      }
    }
    const shown = chosen.map(shownAs);
    if (session === null) this.#chosen.setProject(project, shown, this.#now());
    else this.#chosen.setSession(session, shown, this.#now());
    void this.#chosen.save().catch(() => undefined);
    this.#send();
    const unread = chosen.some((repo) => !this.#own.has(repoKey(repo)));
    if (this.#opened.has(project) && unread) void this.schedule.now();
  }

  /** Asks to start a review, in the project whose page asked when its
      repository is the pull request's. */
  #start(ask: Asked, id: string, again: boolean, asked: string): void {
    const project = this.projectOf(ask, asked);
    if (project === null) return;
    try {
      this.#out.start(project, id, {
        prompt: again ? againPrompt(ask) : reviewPrompt(ask),
        name: reviewName(ask),
        ref: refOf(ask.key),
        worktree: true,
        purpose: "review",
        agent: REVIEWER,
      });
    } catch {
      // A start the plugin may not ask for is no start.
      return;
    }
    this.#pending.set(ask.key, this.#now() + ANSWER_MS);
  }

  /** Lets go of what waits on an answer past its time. */
  #forget(now: number): void {
    for (const [key, until] of this.#pending) {
      if (until <= now) this.#pending.delete(key);
    }
    for (const [id, sent] of this.#sent) {
      if (now - sent.at >= SENT_MS) this.#sent.delete(id);
    }
  }

  #rowOf(ask: Asked, project: string): PageRow {
    const review = this.#reviews.of(ask.key);
    return {
      key: ask.key,
      title: ask.title,
      url: ask.url,
      repo: shownAs(ask),
      number: ask.number,
      author: ask.author,
      at: ask.at,
      draft: ask.draft,
      checks: countsOf(ask),
      standing: this.standingOf(ask),
      session:
        review !== null && review.project === project ? review.session : null,
      refused: this.#refused.has(ask.key),
    };
  }

  /** The user's own pull requests read, each once, or null while none
      have been read. */
  #mine(): MineRow[] | null {
    const reads = [...this.#own.values()].filter((own) => own.pulls !== null);
    if (reads.length === 0) return null;
    const rows = new Map<string, MineRow>();
    for (const own of reads) {
      for (const pull of own.pulls ?? []) {
        if (!rows.has(pull.key)) rows.set(pull.key, mineRowOf(pull));
      }
    }
    return [...rows.values()];
  }

  /** One of the user's own pull requests read, by key, or null. */
  #ownOf(key: string): Pull | null {
    for (const own of this.#own.values()) {
      const found = own.pulls?.find((pull) => pull.key === key);
      if (found !== undefined) return found;
    }
    return null;
  }

  /** The projects whose remotes git could not list, the page's own first,
      then what stands in the way on each host, once a host, the search of
      the reviews asked first. */
  #troubles(page: string): HostTrouble[] {
    const unread = [...this.#unread]
      .sort(([a], [b]) => Number(b === page) - Number(a === page))
      .map(([folder, text]) => ({
        host: "",
        text: troubleText({ kind: "unread", folder, text }),
      }));
    const troubles = new Map<string, string>();
    const add = (trouble: Trouble | null, host: string): void => {
      if (trouble !== null && !troubles.has(host)) {
        troubles.set(host, troubleText(trouble));
      }
    };
    for (const [host, one] of this.#hosts) add(one.trouble, host);
    for (const [key, own] of this.#own) add(own.trouble, hostOfOwn(key));
    return [
      ...unread,
      ...[...troubles].map(([host, text]) => ({ host, text })),
    ];
  }

  #now(): number {
    return this.#clock.now();
  }

  /** One search of every host the open projects' repositories are on,
      leaving out the hosts that are rate limited. */
  async #read(): Promise<Outcome> {
    let now = this.#now();
    if (this.#chosen.using(this.#sessions.keys(), now)) {
      void this.#chosen.save().catch(() => undefined);
    }
    await this.#placeAll();
    const hosts = await this.#searched(now);
    for (const host of [...this.#hosts.keys()]) {
      if (!hosts.has(host)) {
        this.#hosts.delete(host);
        this.#looked.delete(host);
      }
    }
    const reads = [...hosts].map(async (host): Promise<Read> => {
      const until = this.#pauses.until(host, now);
      if (until !== null) {
        return { host, paused: { kind: "limited", host, until } };
      }
      return {
        host,
        answer: await readAsks(this.#gh, host).catch(failed(host)),
      };
    });
    const [answers, owned] = await Promise.all([
      Promise.all(reads),
      this.#readOwn(hosts, now),
    ]);
    now = this.#now();

    let changed = false;
    const fresh: Asked[] = [];
    for (const one of answers) {
      const had = this.#hosts.get(one.host);
      if ("paused" in one) {
        this.#hosts.set(one.host, {
          asks: had?.asks ?? [],
          trouble: one.paused,
        });
        continue;
      }
      const answer = one.answer;
      if ("trouble" in answer) {
        let trouble = answer.trouble;
        if (trouble.kind === "limited") {
          const until = this.#pauses.pause(one.host, trouble.until, now);
          trouble = { ...trouble, until };
        }
        this.#hosts.set(one.host, { asks: had?.asks ?? [], trouble });
        continue;
      }
      if (answer.rate !== null && answer.rate.remaining < LOW_RATE) {
        this.#pauses.pause(one.host, answer.rate.resetAt, now);
      } else {
        this.#pauses.lift(one.host);
      }
      // GitHub takes a review's request away once it is given, so an ask
      // whose review is newer than the one last seen was asked again.
      const before = new Map((had?.asks ?? []).map((ask) => [ask.key, ask]));
      if (this.#looked.has(one.host)) {
        fresh.push(
          ...answer.asks.filter((ask) => {
            const seen = before.get(ask.key);
            return (
              seen === undefined ||
              (ask.reviewed ?? -Infinity) > (seen.reviewed ?? -Infinity)
            );
          }),
        );
      }
      this.#looked.add(one.host);
      if (JSON.stringify(had?.asks ?? null) !== JSON.stringify(answer.asks)) {
        changed = true;
      }
      this.#hosts.set(one.host, { asks: answer.asks, trouble: null });
    }
    if (this.#keepOwn(owned, now)) changed = true;
    this.#updated = now;
    this.#reviews.prune(now);
    this.#tell(fresh);
    this.#send();
    for (const project of this.#projects) this.#out.offer(project);

    const ends = [...hosts]
      .map((host) => this.#pauses.until(host, now))
      .filter((until): until is number => until !== null);
    return {
      watching: hosts.size > 0 || this.#unread.size > 0,
      changed,
      wake: ends.length === 0 ? null : Math.min(...ends),
    };
  }

  /** While a page has been opened, searches the user's pull requests on
      every searched host, and in each repository that is a chip of such
      a page, so a chip's are read in full however many there are
      elsewhere. What was read of a search no longer made goes. */
  #readOwn(hosts: ReadonlySet<string>, now: number): Promise<OwnRead[]> {
    const scopes = new Map<string, Scope>();
    for (const project of this.#opened) {
      if (!this.#projects.includes(project)) continue;
      for (const host of hosts) scopes.set(host, { host });
      const ids = [...this.#sessions]
        .filter(([, of]) => of === project)
        .map(([id]) => id);
      for (const session of [null, ...ids]) {
        for (const repo of this.chipsOf(project, session)) {
          if (hosts.has(repo.host)) scopes.set(repoKey(repo), repo);
        }
      }
    }
    for (const key of [...this.#own.keys()]) {
      if (!scopes.has(key)) this.#own.delete(key);
    }
    return Promise.all(
      [...scopes].map(async ([key, scope]): Promise<OwnRead> => {
        const until = this.#pauses.until(scope.host, now);
        if (until !== null) {
          const paused: Trouble = { kind: "limited", host: scope.host, until };
          return { key, host: scope.host, answer: { trouble: paused } };
        }
        return {
          key,
          host: scope.host,
          answer: await readMine(this.#gh, scope).catch(failed(scope.host)),
        };
      }),
    );
  }

  /** Keeps what the searches of the user's pull requests found, pausing a
      host that is out of calls, and says whether any list changed. */
  #keepOwn(reads: OwnRead[], now: number): boolean {
    let changed = false;
    for (const { key, host, answer } of reads) {
      const had = this.#own.get(key)?.pulls ?? null;
      if ("trouble" in answer) {
        let trouble = answer.trouble;
        if (trouble.kind === "limited") {
          const until =
            this.#pauses.until(host, now) ??
            this.#pauses.pause(host, trouble.until, now);
          trouble = { ...trouble, until };
        }
        this.#own.set(key, { pulls: had, trouble });
        continue;
      }
      if (answer.rate !== null && answer.rate.remaining < LOW_RATE) {
        this.#pauses.pause(host, answer.rate.resetAt, now);
      }
      if (JSON.stringify(had) !== JSON.stringify(answer.pulls)) changed = true;
      this.#own.set(key, { pulls: answer.pulls, trouble: null });
    }
    return changed;
  }

  /** Tells the reviews asked since the last look: one by itself, several
      in one line. */
  #tell(fresh: Asked[]): void {
    const first = fresh[0];
    if (first === undefined) return;
    if (fresh.length === 1) {
      const project = this.projectOf(first) ?? this.#projects[0];
      if (project === undefined) return;
      this.#out.notify(project, askedNote(first), targetOf(first.key));
      return;
    }
    const project =
      fresh.map((ask) => this.projectOf(ask)).find((one) => one !== null) ??
      this.#projects[0];
    if (project === undefined) return;
    this.#out.notify(project, askedNotes(fresh.length), ASKS_TARGET);
  }

  /** Sends again the folds and pages that changed. */
  #send(): void {
    for (const [session, project] of this.#sessions) {
      const shown = JSON.stringify([
        this.asksFor(project, session).map((ask) => [ask.key, ask.author]),
        this.reviewedBy(session).map((ask) => [ask.key, ask.title, ask.url]),
      ]);
      if (this.#folds.get(session) === shown) continue;
      this.#folds.set(session, shown);
      this.#out.fold(project, session);
    }
    for (const project of this.#projects) this.#page(project);
  }

  #page(project: string): void {
    const data = this.dataOf(project);
    const shown = JSON.stringify(data);
    if (this.#pages.get(project) === shown) return;
    this.#pages.set(project, shown);
    this.#out.data(project, data);
  }

  /** Reads the repository of every open project not read yet, or that git
      could not list, and of every one after a Refresh. What was read before
      stands until git answers again. */
  async #placeAll(): Promise<void> {
    const every = this.#replace;
    this.#replace = false;
    await Promise.all(
      this.#projects
        .filter(
          (project) =>
            every || !this.#places.has(project) || this.#unread.has(project),
        )
        .map(async (project) => {
          try {
            const listing = await this.#remotes(project);
            if (!this.#projects.includes(project)) return;
            this.#places.set(project, placeOf(listing));
            this.#unread.delete(project);
          } catch (error) {
            if (!this.#projects.includes(project)) return;
            this.#unread.set(project, (error as Error).message);
          }
        }),
    );
  }

  /** The hosts searched: those of the open projects' repositories that are
      GitHub's own or that gh is signed in to. */
  async #searched(now: number): Promise<Set<string>> {
    const wanted = new Set<string>();
    for (const project of this.#projects) {
      const place = this.#places.get(project);
      if (!place) continue;
      for (const repo of [place.base, ...place.remotes]) wanted.add(repo.host);
    }
    const hosts = new Set<string>();
    for (const host of wanted) {
      if (obvious(host) || (await this.#signedIn(now)).has(host)) {
        hosts.add(host);
      }
    }
    return hosts;
  }

  /** The hosts gh says it is signed in to, as it said within HOSTS_MS.
      Everyone asking at once waits on one call, and while gh cannot say,
      what it said last holds. */
  async #signedIn(now: number): Promise<ReadonlySet<string>> {
    if (this.#signed !== null && now - this.#signedAt < HOSTS_MS) {
      return this.#signed;
    }
    if (this.#asking === null) {
      const asking: Promise<void> = this.#askHosts().then((hosts) => {
        // A Refresh leaves an earlier call's answer behind.
        if (this.#asking !== asking) return;
        this.#asking = null;
        if (hosts === null) return;
        this.#signed = hosts;
        this.#signedAt = now;
      });
      this.#asking = asking;
    }
    await this.#asking;
    return this.#signed ?? new Set();
  }

  /** The hosts `gh auth status` lists, or null when it could not say. */
  async #askHosts(): Promise<Set<string> | null> {
    try {
      const run = await this.#gh(["auth", "status", "--json", "hosts"]);
      const { hosts } = JSON.parse(run.stdout) as { hosts?: unknown };
      if (typeof hosts !== "object" || hosts === null) return null;
      return new Set(Object.keys(hosts).map((host) => host.toLowerCase()));
    } catch {
      return null;
    }
  }
}

/** What came of one search of the user's pull requests. */
interface OwnRead {
  key: string;
  host: string;
  answer: Mine | { trouble: Trouble };
}

/** The most chips a page may choose. */
export const CHIPS_MAX = 50;

/** A repository as the page names it: `owner/name`, with its host when
    that is not github.com. */
export function shownAs(repo: Repo): string {
  const named = `${repo.owner}/${repo.name}`;
  return repo.host === "github.com" ? named : `${repo.host}/${named}`;
}

const HOST = /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:[0-9]{1,5})?$/i;
const PART = /^[a-z0-9._-]{1,100}$/i;

/** The repository a page names, or null for a name that is not one. */
export function repoOfShown(shown: string): Repo | null {
  const parts = shown.split("/");
  if (parts.length !== 2 && parts.length !== 3) return null;
  const [host, owner, name] =
    parts.length === 2 ? ["github.com", ...parts] : parts;
  if (host === undefined || owner === undefined || name === undefined) {
    return null;
  }
  if (host.length > 100 || !HOST.test(host)) return null;
  if (!PART.test(owner) || !PART.test(name)) return null;
  if ([owner, name].some((part) => part === "." || part === "..")) {
    return null;
  }
  return { host: host.toLowerCase(), owner, name };
}

/** The host of a search of the user's pull requests, by its key: the host
    itself, or the first part of a repository's key. */
function hostOfOwn(key: string): string {
  return key.split("/")[0] ?? key;
}

function countsOf(pull: Pick<Pull, "checks">): PageRow["checks"] {
  const checks = checksOf(pull);
  return {
    failed: checks.failed.length,
    passed: checks.passed,
    running: checks.running,
  };
}

function mineRowOf(pull: Pull): MineRow {
  const { kind, who } = reviewsOf(pull);
  return {
    key: pull.key,
    title: pull.title,
    url: pull.url,
    repo: shownAs(pull),
    number: pull.number,
    head: pull.head,
    draft: pull.draft,
    state: stateOf(pull) ?? "ok",
    checks: countsOf(pull),
    review: { kind, who },
    summary: summaryOf(pull),
  };
}

function failed(host: string) {
  return (error: unknown): { trouble: Trouble } => ({
    trouble: {
      kind: "failed",
      host,
      text: error instanceof Error ? error.message : String(error),
    },
  });
}

/** What stands in the way of a search, in a few words. */
export function troubleText(trouble: Trouble): string {
  switch (trouble.kind) {
    case "unread":
      return `Could not read the git remotes in ${trouble.folder}: ${trouble.text}.`;
    case "missing":
      return "gh is not on the PATH.";
    case "signed-out":
      return `Not signed in to ${trouble.host}.`;
    case "limited":
      return trouble.until === null
        ? `Rate limited on ${trouble.host}.`
        : `Rate limited on ${trouble.host} until ${timeOf(trouble.until)}.`;
    case "failed":
      return `gh failed on ${trouble.host}: ${trouble.text}`;
    case "gone":
      return `${trouble.host} cannot find ${trouble.repo}.`;
  }
}
