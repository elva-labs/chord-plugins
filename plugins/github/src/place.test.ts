import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { placeOf, reader } from "./place.js";

const API = { host: "github.com", owner: "orbit", name: "api" };
const FORK = { host: "github.com", owner: "ada", name: "api" };

function listing(...lines: string[]): string {
  return `${lines.join("\n")}\n`;
}

it("takes the remote gh was told is the base", () => {
  expect(
    placeOf(
      listing(
        "remote.origin.url git@github.com:ada/api.git",
        "remote.origin.fetch +refs/heads/*:refs/remotes/origin/*",
        "remote.team.url https://github.com/orbit/api.git",
        "remote.team.gh-resolved base",
      ),
    ),
  ).toEqual({ base: API, remotes: [API, FORK] });
});

it("takes upstream, then github, then origin, then the first remote", () => {
  const both = [
    "remote.origin.url git@github.com:ada/api.git",
    "remote.upstream.url git@github.com:orbit/api.git",
  ];
  expect(placeOf(listing(...both))?.base).toEqual(API);
  expect(
    placeOf(
      listing(
        "remote.origin.url git@github.com:ada/api.git",
        "remote.github.url git@github.com:orbit/api.git",
      ),
    )?.base,
  ).toEqual(API);
  expect(
    placeOf(
      listing(
        "remote.mirror.url git@github.com:orbit/api.git",
        "remote.origin.url git@github.com:ada/api.git",
      ),
    )?.base,
  ).toEqual(FORK);
  expect(
    placeOf(
      listing(
        "remote.second.url git@github.com:ada/api.git",
        "remote.first.url git@github.com:orbit/api.git",
      ),
    )?.base,
  ).toEqual(FORK);
});

it("passes over remotes on no host, and answers null when none is on one", () => {
  expect(
    placeOf(
      listing(
        "remote.upstream.url /srv/mirror/api.git",
        "remote.origin.url ssh://git@GHE.corp.example/platform/infra.git",
      ),
    ),
  ).toEqual({
    base: { host: "ghe.corp.example", owner: "platform", name: "infra" },
    remotes: [{ host: "ghe.corp.example", owner: "platform", name: "infra" }],
  });
  expect(placeOf(listing("remote.origin.url /srv/mirror/api.git"))).toBeNull();
  expect(placeOf("")).toBeNull();
});

it("lists a repository once however many remotes point at it", () => {
  expect(
    placeOf(
      listing(
        "remote.origin.url git@github.com:orbit/api.git",
        "remote.https.url https://github.com/orbit/api",
        "remote.origin.pushurl git@github.com:ada/api.git",
      ),
    ),
  ).toEqual({ base: API, remotes: [API] });
});

/** Runs with a `git` on the PATH that does what the shell line says. */
async function withGit(
  line: string,
  run: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "github-place-"));
  const path = process.env.PATH;
  await writeFile(join(dir, "git"), `#!/bin/sh\n${line}\n`, { mode: 0o755 });
  process.env.PATH = `${dir}:${path}`;
  try {
    await run(dir);
  } finally {
    process.env.PATH = path;
    await rm(dir, { recursive: true, force: true });
  }
}

/** Long enough for a slow machine to start a shell. */
const LIMIT_MS = 30_000;

it("answers with no remotes for a folder that is gone, is no checkout or has none", async () => {
  for (const line of [
    "exit 1",
    "echo 'fatal: not a git repository: /gone/.git' >&2; exit 128",
  ]) {
    await withGit(line, async (dir) => {
      expect(await reader(LIMIT_MS)(dir)).toBe("");
      expect(await reader(LIMIT_MS)(join(dir, "gone"))).toBe("");
    });
  }
});

it("says why git could not list a folder's remotes", async () => {
  await withGit(
    "echo 'fatal: bad config line 1' >&2; exit 128",
    async (dir) => {
      await expect(reader(LIMIT_MS)(dir)).rejects.toThrow(
        "git said fatal: bad config line 1",
      );
    },
  );
});

it("says git gave no answer when it takes too long", async () => {
  await withGit("exec sleep 60", async (dir) => {
    await expect(reader(1000)(dir)).rejects.toThrow(
      "git gave no answer within 1 second",
    );
  });
});
