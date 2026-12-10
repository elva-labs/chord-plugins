/**
 * The signed-in user's own open pull requests in one repository or on a
 * whole host, newest first: one search through `gh api graphql`. Titles
 * and reviewers' names come out of here as plain words, as the reviews
 * asked do.
 */

import { urlOf, type Repo } from "./address.js";
import { Missing, type Gh, type Trouble } from "./gh.js";
import {
  failedOf,
  isObject,
  parse,
  path,
  PULL,
  pullOf,
  rateOf,
  text,
  type Pull,
  type Read,
} from "./pulls.js";
import { named, plain, TITLE_MAX } from "./requests.js";

/** How many of the user's pull requests are read in one search. */
export const MAX_MINE = 30;

/** Where a search looks: one repository, or every one on a host. */
export type Scope = Repo | { host: string };

/** What one search answered. */
export interface Mine {
  pulls: Pull[];
  rate: Read["rate"];
}

const QUERY = `query($q: String!) {
  rateLimit { remaining resetAt }
  search(type: ISSUE, query: $q, first: ${MAX_MINE}) { nodes {
    ... on PullRequest { repository { name owner { login } } }
    ...pull
  } }
}
${PULL}`;

/** The arguments of the search's call to gh. */
export function mineArgs(scope: Scope): string[] {
  const repo = "owner" in scope ? ` repo:${scope.owner}/${scope.name}` : "";
  return [
    "api",
    "graphql",
    "--hostname",
    scope.host,
    "-f",
    `query=${QUERY}`,
    "-f",
    `q=is:pr is:open author:@me${repo} sort:created-desc`,
  ];
}

/** Reads the user's open pull requests in a repository or on a host, or
    says what stood in the way. */
export async function readMine(
  run: Gh,
  scope: Scope,
): Promise<Mine | { trouble: Trouble }> {
  let answer;
  try {
    answer = await run(mineArgs(scope), { host: scope.host });
  } catch (error) {
    if (error instanceof Missing) return { trouble: { kind: "missing" } };
    throw error;
  }
  const parsed = parse(answer.stdout);
  const data = parsed?.data;
  if (!isObject(data) || !isObject(data.search)) {
    return { trouble: failedOf(answer, parsed, scope.host) };
  }
  const nodes = path(data, ["search", "nodes"]);
  const pulls: Pull[] = [];
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const repo = repoOf(scope.host, node) ?? ("owner" in scope ? scope : null);
    if (repo === null) continue;
    const pull = pullOf(repo, node);
    if (pull === null) continue;
    pulls.push({
      ...pull,
      title: plain(pull.title, TITLE_MAX) || `#${pull.number}`,
      url: urlOf(pull),
      reviews: pull.reviews.map((one) => ({ ...one, who: named(one.who) })),
      asked: pull.asked.map(named).filter(Boolean),
    });
  }
  return { pulls, rate: rateOf(data) };
}

/** The repository a pull request found on a host is in, or null when
    GitHub did not say. */
function repoOf(host: string, node: unknown): Repo | null {
  if (!isObject(node) || !isObject(node.repository)) return null;
  const { name, owner } = node.repository;
  const login = isObject(owner) ? text(owner.login) : "";
  if (text(name) === "" || login === "") return null;
  return { host, owner: login, name: text(name) };
}
