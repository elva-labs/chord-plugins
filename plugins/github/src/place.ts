/**
 * The repository a folder is a checkout of, read from its git remotes the
 * way gh picks one: the remote gh was told is the base, else upstream,
 * github, origin, and then the first. That is where a session's pull
 * requests are opened; the remotes are where their branches can come from.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { repoKey, repoOfRemote, type Repo } from "./address.js";

/** A folder's repository, and every repository its remotes point at. */
export interface Place {
  base: Repo;
  remotes: Repo[];
}

/** Reads a folder's remotes as `git config --get-regexp` lists them, or
    answers with nothing for a folder that is not a checkout. It throws
    when git could not tell, saying why in a few words. */
export type Remotes = (cwd: string) => Promise<string>;

/** How long git may take to list a folder's remotes. */
export const GIT_MS = 10_000;

/** How much of what git said goes in why it failed. */
const SAID = 300;

/** Asks git in the folder, giving it `timeoutMs` to answer. */
export function reader(timeoutMs: number): Remotes {
  return (cwd) =>
    new Promise((resolve, reject) => {
      if (!existsSync(cwd)) {
        resolve("");
        return;
      }
      execFile(
        "git",
        ["config", "--get-regexp", "^remote\\."],
        {
          cwd,
          // What git says is read below, so it says it in English.
          env: { ...process.env, LC_ALL: "C" },
          timeout: timeoutMs,
          windowsHide: true,
        },
        (error, stdout, stderr) => {
          if (error === null) {
            resolve(stdout);
            return;
          }
          // git ends with 1 when no key matches, in a checkout or not.
          const code = (error as { code?: unknown }).code;
          if (code === 1 || /not a git repository/i.test(stderr)) {
            resolve("");
            return;
          }
          reject(new Error(why(error, stderr, timeoutMs)));
        },
      );
    });
}

/** git as the plugin runs it. */
export const remotes: Remotes = reader(GIT_MS);

/** Why git did not list the remotes, as one line. */
function why(error: Error, stderr: string, timeoutMs: number): string {
  const { code, killed, signal } = error as {
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
  };
  if (code === "ENOENT") return "git is not on the PATH";
  if (killed === true) {
    const seconds = Math.max(1, Math.round(timeoutMs / 1000));
    return `git gave no answer within ${seconds} second${seconds === 1 ? "" : "s"}`;
  }
  if (typeof signal === "string") return `git was ended by ${signal}`;
  const text = stderr.split(/\s+/).filter(Boolean).join(" ");
  if (text === "") return "git failed and said nothing";
  const short =
    text.length > SAID ? `${text.slice(0, SAID).trimEnd()}...` : text;
  return `git said ${short.replace(/\.$/, "")}`;
}

const ORDER = ["upstream", "github", "origin"];

/** The place a folder's remotes describe, or null when none of them is on
    a host. */
export function placeOf(listing: string): Place | null {
  const urls = new Map<string, string>();
  let based: string | null = null;
  const names: string[] = [];
  for (const line of listing.split("\n")) {
    const found = /^remote\.(.+)\.(url|gh-resolved)\s+(.*)$/.exec(line.trim());
    if (found === null) continue;
    const [, name, key, value] = found;
    if (!name || value === undefined) continue;
    if (key === "url" && !urls.has(name)) {
      urls.set(name, value);
      names.push(name);
    }
    if (key === "gh-resolved" && value.trim() === "base") based = name;
  }
  const repos = new Map<string, Repo>();
  for (const name of names) {
    const repo = repoOfRemote(urls.get(name) ?? "");
    if (repo !== null) repos.set(name, repo);
  }
  if (repos.size === 0) return null;
  const ranked = [...repos.keys()].sort((a, b) => rank(a) - rank(b));
  const chosen =
    based !== null && repos.has(based) ? based : (ranked[0] as string);
  const base = repos.get(chosen) as Repo;
  const seen = new Set<string>();
  const all: Repo[] = [];
  for (const repo of [base, ...repos.values()]) {
    const key = repoKey(repo);
    if (seen.has(key)) continue;
    seen.add(key);
    all.push(repo);
  }
  return { base, remotes: all };
}

function rank(name: string): number {
  const at = ORDER.indexOf(name);
  return at === -1 ? ORDER.length : at;
}
