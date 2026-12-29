/**
 * Pull requests as this plugin knows them, and the one call per repository
 * that reads them: a GraphQL query through `gh api` that asks for every
 * pull request wanted there, by number and by head branch, with their
 * checks and reviews, and for what the signed-in user may do with them.
 * Nothing here knows about sessions or about the app.
 */

import { pullKey, repoKey, type PullRef, type Repo } from "./address.js";
import { Missing, troubleOf, type Gh, type Run, type Trouble } from "./gh.js";

/** How a check stands, in gh's own buckets. */
export type Bucket = "pass" | "fail" | "pending" | "skipping";

/** One check on the head commit: a check run or a commit status. */
export interface Check {
  name: string;
  bucket: Bucket;
}

export interface QueueRun {
  id: number;
  cancelled: boolean;
  failed: string[];
}

export interface Removal {
  id: string;
  at: number;
  reason: string | null;
  run: QueueRun | null;
}

export interface Queue {
  merge: "queued" | "auto" | null;
  removals: Removal[];
  endCursor?: string;
}

/** A reviewer's latest review. */
export interface Review {
  login: string;
  state: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | "DISMISSED" | string;
  /** When it was submitted, in milliseconds since the epoch. */
  at: number;
  /** How many inline comments it holds. */
  comments: number;
  /** Whether a bot gave it. */
  bot: boolean;
}

/** Someone on GitHub, by login. Their profile's name is free text, so it
    is never read. */
export interface Person {
  login: string;
}

/** A comment in the pull request's conversation. */
export interface Comment extends Person {
  /** Whether a bot wrote it. */
  bot: boolean;
  /** When it was written, in milliseconds since the epoch. */
  at: number;
}

/** A pull request. */
export interface Pull extends PullRef {
  key: string;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  draft: boolean;
  head: string;
  headOid: string;
  /** The repository the head branch is in, or null when it is gone. */
  headRepo: Repo | null;
  base: string;
  /** The commit the base branch is at. */
  baseOid: string;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** GitHub's mergeStateStatus: CLEAN, BLOCKED, BEHIND, DIRTY, ... */
  mergeState: string;
  /** GitHub's reviewDecision, or null when the repository asks for none. */
  decision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  checks: Check[];
  reviews: Review[];
  /** Who has been asked for a review and has not given one yet. */
  asked: string[];
  /** When it was merged or closed, in milliseconds since the epoch. */
  closedAt: number | null;
  /** The newest comments of its conversation, oldest first. */
  comments: Comment[];
  /** How many comments its conversation holds in all. */
  commentCount: number;
  /** Who merged it, or who closed it last, when that is known. */
  mergedBy: Person | null;
  closedBy: Person | null;
  /** Available only on a complete read of a watched open pull request. */
  queue?: Queue;
}

/** How the signed-in user may merge into a repository. */
export interface Rights {
  /** The user's permission: ADMIN, MAINTAIN, WRITE, TRIAGE or READ. */
  permission: string | null;
  /** The method the repository merges with by default, as gh's flag. */
  method: "merge" | "squash" | "rebase" | null;
}

/** Read from the start of the watch until a removal gives us a cursor. */
export interface QueueStart {
  since: number;
  after?: string;
}

/** What to read in one repository. */
export interface Ask extends Repo {
  numbers: number[];
  branches: string[];
  /** Earliest removal still wanted by a watch, by pull request number. */
  queueFrom?: Map<number, QueueStart>;
}

/** What one repository's call answered. */
export interface Read {
  repo: Repo;
  rights: Rights;
  /** Every pull request found, by key. */
  pulls: Map<string, Pull>;
  /** The keys of the pull requests found for each branch asked about. */
  branches: Map<string, string[]>;
  /** The signed-in user's login. */
  viewer: string | null;
  /** How many calls are left, and when that count starts again, in
      milliseconds since the epoch. */
  rate: { remaining: number; resetAt: number } | null;
  /** What the answer's errors said, as one line, such as why a pull
      request asked for is not in `pulls`. */
  said: string;
}

/** How many pull requests a branch is looked up for. */
const PER_BRANCH = 5;

/** How many of a conversation's newest comments are read. */
export const COMMENTS = 20;

/** How many of a head commit's checks are read. */
export const CHECKS = 100;

/** The name of a check past the first CHECKS, which stands in for those
    not read when GitHub says one of them failed or is running. */
export const UNREAD = `A check past the first ${CHECKS}`;

/** The head commit's checks, as a pull request's fields in a query. */
export const HEAD_CHECKS = `commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: ${CHECKS}) {
    totalCount
    nodes {
      __typename
      ... on CheckRun { name status conclusion startedAt completedAt
        checkSuite { workflowRun { workflow { name } } } }
      ... on StatusContext { context state createdAt }
    }
  } } } } }`;

/** A pull request's fields, as a query's fragment named `pull`. */
export const PULL = `fragment pull on PullRequest {
  number title url state isDraft headRefName headRefOid baseRefName baseRefOid
  mergeable mergeStateStatus reviewDecision closedAt mergedAt
  headRepository { name owner { login } }
  reviewRequests(first: 20) { nodes { requestedReviewer {
    __typename
    ... on User { login }
    ... on Team { name }
    ... on Bot { login }
    ... on Mannequin { login }
  } } }
  latestReviews(first: 30) { nodes {
    state submittedAt
    author { __typename login }
    comments { totalCount }
  } }
  comments(last: ${COMMENTS}) { totalCount nodes {
    createdAt
    author { __typename login }
  } }
  mergedBy { login }
  timelineItems(last: 1, itemTypes: [CLOSED_EVENT]) { nodes {
    ... on ClosedEvent { actor { login } }
  } }
  ${HEAD_CHECKS}
}`;

/** The query for one repository, and the variables it takes. */
export function queryOf(ask: Ask): { query: string; fields: string[] } {
  const numbers = [...new Set(ask.numbers)].filter(
    (n) => Number.isSafeInteger(n) && n > 0,
  );
  const branches = [...new Set(ask.branches)];
  const declared = ["$owner: String!", "$name: String!"];
  const fields = ["-f", `owner=${ask.owner}`, "-f", `name=${ask.name}`];
  const asked: string[] = [];
  numbers.forEach((number, at) => {
    const from = ask.queueFrom?.get(number);
    let queue = "";
    if (from) {
      const arg = from.after ? "after" : "since";
      // GitHub excludes the since second. Include the watch's whole first second.
      const before = Math.floor(from.since / 1000) * 1000 - 1000;
      declared.push(`$q${at}: ${from.after ? "String" : "DateTime"}!`);
      fields.push(
        "-f",
        `q${at}=${from.after ?? new Date(before).toISOString()}`,
      );
      queue = `
      isInMergeQueue autoMergeRequest { enabledAt }
      removals: timelineItems(first: 5, ${arg}: $q${at}, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
        pageInfo { endCursor }
        nodes { ... on RemovedFromMergeQueueEvent {
          id createdAt reason
          beforeCommit { statusCheckRollup { contexts(first: ${CHECKS}) { nodes {
            ... on CheckRun { name conclusion checkSuite { conclusion workflowRun { databaseId event } } }
          } } } }
        } }
      }`;
    }
    asked.push(`n${at}: pullRequest(number: ${number}) { ...pull${queue} }`);
  });
  branches.forEach((branch, at) => {
    declared.push(`$b${at}: String!`);
    fields.push("-f", `b${at}=${branch}`);
    asked.push(
      `b${at}: pullRequests(headRefName: $b${at}, first: ${PER_BRANCH}, states: [OPEN, CLOSED, MERGED], orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ...pull } }`,
    );
  });
  const query = `query(${declared.join(", ")}) {
  viewer { login }
  rateLimit { remaining resetAt }
  repository(owner: $owner, name: $name) {
    viewerPermission viewerDefaultMergeMethod
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed
    ${asked.join("\n    ")}
  }
}
${PULL}`;
  return { query, fields: ["-f", `query=${query}`, ...fields] };
}

/** Reads what one repository holds of what is asked, or says what stood
    in the way, or that the repository is not there. A pull request that
    is not there is left out of the answer; the rest still comes. */
export async function readRepo(
  run: Gh,
  ask: Ask,
  withoutQueue?: Set<string>,
): Promise<Read | { trouble: Trouble } | { gone: true; said: string }> {
  const { fields } = queryOf(ask);
  let answer;
  try {
    answer = await run(["api", "graphql", "--hostname", ask.host, ...fields], {
      host: ask.host,
    });
  } catch (error) {
    if (error instanceof Missing) return { trouble: { kind: "missing" } };
    throw error;
  }
  const parsed = parse(answer.stdout);
  const data = parsed?.data;
  if (!isObject(data) || !isObject(data.repository)) {
    // Older Enterprise schemas reject the entire query before executing it.
    if (ask.queueFrom?.size && lacksQueue(parsed, answer.stderr)) {
      withoutQueue?.add(ask.host);
      return readRepo(run, { ...ask, queueFrom: undefined });
    }
    if (parsed !== null && gone(parsed)) {
      return { gone: true, said: messages(parsed) };
    }
    return { trouble: failedOf(answer, parsed, ask.host) };
  }
  const read = readOf(ask, data);
  const errors = Array.isArray(parsed?.errors) ? parsed.errors : [];
  if (errors.length || answer.code !== 0) {
    const affected = affectedPulls(data.repository, errors);
    for (const pull of read.pulls.values()) {
      if (!affected || affected.has(pull.number)) delete pull.queue;
    }
  }
  return {
    ...read,
    said: parsed === null ? "" : messages(parsed),
  };
}

/** gh can exit unsuccessfully with a partial GraphQL answer. A null
    result means the failure cannot be limited to particular pulls. */
function affectedPulls(
  repository: Record<string, unknown>,
  errors: unknown[],
): Set<number> | null {
  if (!errors.length) return null;
  const affected = new Set<number>();
  for (const error of errors) {
    if (!isObject(error) || !Array.isArray(error.path)) return null;
    const [root, field, nodes, index] = error.path;
    if (root === "viewer" || root === "rateLimit") continue;
    if (root !== "repository" || typeof field !== "string") return null;
    const value = repository[field];
    if (/^n\d+$/.test(field)) {
      if (isObject(value) && typeof value.number === "number")
        affected.add(value.number);
    } else if (
      /^b\d+$/.test(field) &&
      nodes === "nodes" &&
      typeof index === "number"
    ) {
      const number = path(value, ["nodes", index, "number"]);
      if (typeof number === "number") affected.add(number);
    } else if (!Object.hasOwn(repository, field)) return null;
  }
  return affected;
}

function lacksQueue(
  parsed: Record<string, unknown> | null,
  stderr: string,
): boolean {
  const why = `${parsed ? messages(parsed) : ""} ${stderr}`;
  const field =
    /isInMergeQueue|autoMergeRequest|RemovedFromMergeQueueEvent|REMOVED_FROM_MERGE_QUEUE_EVENT|beforeCommit|workflowRun|databaseId|enabledAt|since/i;
  const unsupported =
    /doesn't exist|not defined|unknown|cannot query|does not exist|not a valid|invalid value|invalid enum|doesn't accept/i;
  return field.test(why) && unsupported.test(why);
}

/** What stood in the way of a GraphQL call that did not answer with what
    it asked for: what gh said, or what the answer's errors say. */
export function failedOf(
  answer: Run,
  parsed: Record<string, unknown> | null,
  host: string,
): Trouble {
  const trouble = troubleOf(
    answer.code === 0 ? { ...answer, code: 1 } : answer,
    host,
  ) ?? { kind: "failed", host, text: "gh answered nothing" };
  if (trouble.kind === "failed" && parsed !== null) {
    const said = messages(parsed);
    if (/rate limit/i.test(said)) return { kind: "limited", host, until: null };
    if (said !== "") return { ...trouble, text: said };
  }
  if (trouble.kind === "limited") {
    return { ...trouble, until: rateOf(parsed?.data)?.resetAt ?? null };
  }
  return trouble;
}

/** What one repository's answer holds. */
export function readOf(
  ask: Ask,
  data: Record<string, unknown>,
): Omit<Read, "said"> {
  const repository = data.repository as Record<string, unknown>;
  const repo: Repo = { host: ask.host, owner: ask.owner, name: ask.name };
  const pulls = new Map<string, Pull>();
  const branches = new Map<string, string[]>();
  const numbers = [...new Set(ask.numbers)].filter(
    (n) => Number.isSafeInteger(n) && n > 0,
  );
  numbers.forEach((_, at) => {
    const pull = pullOf(repo, repository[`n${at}`]);
    if (pull !== null) pulls.set(pull.key, pull);
  });
  [...new Set(ask.branches)].forEach((branch, at) => {
    const found = repository[`b${at}`];
    const nodes =
      isObject(found) && Array.isArray(found.nodes) ? found.nodes : [];
    const keys: string[] = [];
    for (const node of nodes) {
      const pull = pullOf(repo, node);
      if (pull === null) continue;
      // The numbered read carries the queue fields. A merge or close
      // already visible on the branch takes precedence over them.
      if (!pulls.has(pull.key) || pull.state !== "OPEN") {
        pulls.set(pull.key, pull);
      }
      keys.push(pull.key);
    }
    branches.set(branch, keys);
  });
  const viewer = isObject(data.viewer) ? text(data.viewer.login) : null;
  return {
    repo,
    rights: rightsOf(repository),
    pulls,
    branches,
    viewer: viewer === "" ? null : viewer,
    rate: rateOf(data),
  };
}

function rightsOf(repository: Record<string, unknown>): Rights {
  const permission = text(repository.viewerPermission) || null;
  const allowed: Rights["method"][] = [];
  if (repository.mergeCommitAllowed === true) allowed.push("merge");
  if (repository.squashMergeAllowed === true) allowed.push("squash");
  if (repository.rebaseMergeAllowed === true) allowed.push("rebase");
  const preferred = text(repository.viewerDefaultMergeMethod).toLowerCase();
  const method =
    (allowed.find((one) => one === preferred) ?? allowed[0]) || null;
  return { permission, method };
}

export function rateOf(data: unknown): Read["rate"] {
  if (!isObject(data) || !isObject(data.rateLimit)) return null;
  const remaining = data.rateLimit.remaining;
  const resetAt = Date.parse(text(data.rateLimit.resetAt));
  if (typeof remaining !== "number" || Number.isNaN(resetAt)) return null;
  return { remaining, resetAt };
}

/** A pull request from the query's answer, or null when there is none. */
export function pullOf(repo: Repo, node: unknown): Pull | null {
  if (!isObject(node)) return null;
  const number = node.number;
  const url = text(node.url);
  if (typeof number !== "number" || url === "") return null;
  const state = text(node.state);
  const ref: PullRef = { ...repo, number };
  const head = isObject(node.headRepository) ? node.headRepository : null;
  const headOwner = head && isObject(head.owner) ? text(head.owner.login) : "";
  const closed = Date.parse(text(node.mergedAt) || text(node.closedAt));
  return {
    ...ref,
    key: pullKey(ref),
    title: text(node.title),
    url,
    state: state === "MERGED" || state === "CLOSED" ? state : "OPEN",
    draft: node.isDraft === true,
    head: text(node.headRefName),
    headOid: text(node.headRefOid),
    headRepo:
      head !== null && headOwner !== "" && text(head.name) !== ""
        ? { host: repo.host, owner: headOwner, name: text(head.name) }
        : null,
    base: text(node.baseRefName),
    baseOid: text(node.baseRefOid),
    mergeable:
      node.mergeable === "MERGEABLE" || node.mergeable === "CONFLICTING"
        ? node.mergeable
        : "UNKNOWN",
    mergeState: text(node.mergeStateStatus) || "UNKNOWN",
    decision:
      node.reviewDecision === "APPROVED" ||
      node.reviewDecision === "CHANGES_REQUESTED" ||
      node.reviewDecision === "REVIEW_REQUIRED"
        ? node.reviewDecision
        : null,
    checks: checksIn(node.commits),
    reviews: reviewsOf(node.latestReviews),
    asked: askedOf(node.reviewRequests),
    closedAt: Number.isNaN(closed) ? null : closed,
    comments: commentsOf(node.comments),
    commentCount: Number(path(node, ["comments", "totalCount"])) || 0,
    mergedBy: personOf(node.mergedBy),
    closedBy: personOf(path(node.timelineItems, ["nodes", 0, "actor"])),
    queue: queueOf(node),
  };
}

/** Only the merge group's run on the commit GitHub removed can explain
    the removal. A push can have checks on the very same commit. */
function queueRun(commit: unknown): QueueRun | null {
  const checks = path(commit, ["statusCheckRollup", "contexts", "nodes"]);
  if (!Array.isArray(checks)) return null;
  const runs = new Map<number, QueueRun>();
  for (const check of checks) {
    if (!isObject(check) || !isObject(check.checkSuite)) continue;
    const suite = check.checkSuite;
    const run = suite.workflowRun;
    if (!isObject(run) || run.event !== "merge_group") continue;
    const id = run.databaseId;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id <= 0)
      continue;
    const found = runs.get(id) ?? {
      id,
      cancelled: suite.conclusion === "CANCELLED",
      failed: [],
    };
    const result = text(check.conclusion);
    if (
      bucketOf(result) === "fail" &&
      result !== "CANCELLED" &&
      text(check.name)
    ) {
      found.failed.push(text(check.name));
    }
    runs.set(id, found);
  }
  const all = [...runs.values()];
  return (
    all.find((one) => !one.cancelled && one.failed.length > 0) ??
    all.find((one) => one.failed.length > 0) ??
    all.find((one) => one.cancelled) ??
    (all.length === 1 ? all[0]! : null)
  );
}

function queueOf(node: Record<string, unknown>): Queue | undefined {
  const nodes = path(node.removals, ["nodes"]);
  if (
    node.state !== "OPEN" ||
    node.mergedAt !== null ||
    node.mergedBy !== null ||
    node.closedAt !== null ||
    !text(node.baseRefName) ||
    typeof node.isInMergeQueue !== "boolean" ||
    (node.autoMergeRequest !== null &&
      !text(path(node.autoMergeRequest, ["enabledAt"]))) ||
    !Array.isArray(nodes)
  ) {
    return;
  }
  const removals: Removal[] = [];
  for (const item of nodes) {
    if (!isObject(item)) continue;
    const id = text(item.id);
    const at = Date.parse(text(item.createdAt));
    const reason = text(item.reason);
    // A normal merge has its own removal, even if state still reads OPEN.
    if (reason === "merged" || reason === "already_merged") return;
    if (
      !id ||
      !Number.isFinite(at) ||
      (item.beforeCommit !== null && !isObject(item.beforeCommit))
    ) {
      continue;
    }
    removals.push({
      id,
      at,
      reason: /^[a-z0-9_]{1,60}$/.test(reason) ? reason : null,
      run: reason === "manual" ? null : queueRun(item.beforeCommit),
    });
  }
  return {
    merge: node.isInMergeQueue
      ? "queued"
      : node.autoMergeRequest
        ? "auto"
        : null,
    removals,
    endCursor:
      text(path(node.removals, ["pageInfo", "endCursor"])) || undefined,
  };
}

/** Someone as GitHub writes an author or an actor, or null for none. */
export function personOf(author: unknown): Person | null {
  if (!isObject(author)) return null;
  const login = text(author.login);
  if (login === "") return null;
  return { login };
}

/** The conversation's comments read, oldest first. A comment whose
    author is gone is left out. */
export function commentsOf(comments: unknown): Comment[] {
  const nodes = path(comments, ["nodes"]);
  if (!Array.isArray(nodes)) return [];
  const found: Comment[] = [];
  for (const node of nodes) {
    if (!isObject(node)) continue;
    const person = personOf(node.author);
    if (person === null) continue;
    found.push({
      ...person,
      bot: isBot(node.author, person.login),
      at: Date.parse(text(node.createdAt)) || 0,
    });
  }
  return found.sort((a, b) => a.at - b.at);
}

/** Whether an author is a bot, by its kind or its login. */
function isBot(author: unknown, login: string): boolean {
  return (
    (isObject(author) && author.__typename === "Bot") || login.endsWith("[bot]")
  );
}

/** gh's buckets for a check's conclusion or state. */
export function bucketOf(state: string): Bucket {
  switch (state) {
    case "SUCCESS":
      return "pass";
    case "SKIPPED":
    case "NEUTRAL":
      return "skipping";
    case "ERROR":
    case "FAILURE":
    case "CANCELLED":
    case "TIMED_OUT":
    case "ACTION_REQUIRED":
    case "STARTUP_FAILURE":
      return "fail";
    default:
      return "pending";
  }
}

/** The head commit's checks, one per name, the newest of each. A check
    run that has not started yet is newer than any that has. Past the
    first CHECKS, GitHub's state of them all stands in for the rest. */
export function checksIn(commits: unknown): Check[] {
  const rollup = path(commits, ["nodes", 0, "commit", "statusCheckRollup"]);
  const contexts = path(rollup, ["contexts", "nodes"]);
  if (!Array.isArray(contexts)) return [];
  const newest = new Map<string, { at: number; check: Check }>();
  for (const context of contexts) {
    if (!isObject(context)) continue;
    let name: string;
    let state: string;
    let at: number;
    if (context.__typename === "CheckRun") {
      const workflow = text(
        path(context, ["checkSuite", "workflowRun", "workflow", "name"]),
      );
      name =
        workflow === ""
          ? text(context.name)
          : `${workflow} / ${text(context.name)}`;
      state =
        context.status === "COMPLETED"
          ? text(context.conclusion)
          : text(context.status);
      at = Date.parse(text(context.startedAt)) || Number.POSITIVE_INFINITY;
    } else if (context.__typename === "StatusContext") {
      name = text(context.context);
      state = text(context.state);
      at = Date.parse(text(context.createdAt)) || 0;
    } else {
      continue;
    }
    if (name === "") continue;
    const had = newest.get(name);
    if (had !== undefined && had.at > at) continue;
    newest.set(name, { at, check: { name, bucket: bucketOf(state) } });
  }
  const checks = [...newest.values()].map((one) => one.check);
  const total = path(rollup, ["contexts", "totalCount"]);
  if (typeof total !== "number" || total <= contexts.length) return checks;
  const all = text(path(rollup, ["state"]));
  const any = (...buckets: Bucket[]): boolean =>
    checks.some((check) => buckets.includes(check.bucket));
  if ((all === "FAILURE" || all === "ERROR") && !any("fail")) {
    checks.push({ name: UNREAD, bucket: "fail" });
  } else if ((all === "PENDING" || all === "EXPECTED") && !any("pending")) {
    checks.push({ name: UNREAD, bucket: "pending" });
  }
  return checks;
}

export function reviewsOf(latest: unknown): Review[] {
  const nodes = path(latest, ["nodes"]);
  if (!Array.isArray(nodes)) return [];
  const reviews: Review[] = [];
  for (const node of nodes) {
    if (!isObject(node) || !isObject(node.author)) continue;
    const login = text(node.author.login);
    if (login === "") continue;
    reviews.push({
      login,
      state: text(node.state),
      at: Date.parse(text(node.submittedAt)) || 0,
      comments: Number(path(node, ["comments", "totalCount"])) || 0,
      bot: isBot(node.author, login),
    });
  }
  return reviews;
}

function askedOf(requests: unknown): string[] {
  const nodes = path(requests, ["nodes"]);
  if (!Array.isArray(nodes)) return [];
  const asked: string[] = [];
  for (const node of nodes) {
    const reviewer = path(node, ["requestedReviewer"]);
    if (!isObject(reviewer)) continue;
    const name = text(reviewer.login) || text(reviewer.name);
    if (name !== "") asked.push(name);
  }
  return asked;
}

/** Whether an answer says the repository itself is not there. */
function gone(answer: Record<string, unknown>): boolean {
  if (!Array.isArray(answer.errors)) return false;
  return answer.errors.some(
    (error) =>
      isObject(error) &&
      error.type === "NOT_FOUND" &&
      Array.isArray(error.path) &&
      error.path[0] === "repository",
  );
}

/** What the errors of an answer say, as one line. */
function messages(answer: Record<string, unknown>): string {
  if (!Array.isArray(answer.errors)) return "";
  return answer.errors
    .map((error) => (isObject(error) ? text(error.message) : ""))
    .filter((message) => message !== "")
    .join("; ");
}

export function parse(stdout: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(stdout);
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

export function path(value: unknown, steps: (string | number)[]): unknown {
  let at = value;
  for (const step of steps) {
    if (typeof step === "number") {
      if (!Array.isArray(at)) return undefined;
      at = at[step];
    } else {
      if (!isObject(at)) return undefined;
      at = at[step];
    }
  }
  return at;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** The repositories to read, one ask each, from the pull requests and the
    branches wanted. */
export function asksOf(
  refs: PullRef[],
  branches: { repo: Repo; branch: string }[],
): Ask[] {
  const asks = new Map<string, Ask>();
  const askOf = (repo: Repo): Ask => {
    const key = repoKey(repo);
    let ask = asks.get(key);
    if (ask === undefined) {
      ask = {
        host: repo.host,
        owner: repo.owner,
        name: repo.name,
        numbers: [],
        branches: [],
      };
      asks.set(key, ask);
    }
    return ask;
  };
  for (const ref of refs) {
    const ask = askOf(ref);
    if (!ask.numbers.includes(ref.number)) ask.numbers.push(ref.number);
  }
  for (const { repo, branch } of branches) {
    const ask = askOf(repo);
    if (!ask.branches.includes(branch)) ask.branches.push(branch);
  }
  return [...asks.values()];
}
