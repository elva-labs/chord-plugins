import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
  Chosen,
  FRESH_CHOSEN_MS,
  KEPT_CHOSEN_MS,
  MAX_CHOSEN,
} from "./chosen.js";

const NOW = Date.parse("2026-12-10T10:00:00Z");
const valid = (repo: string) => /^[a-z]+\/[a-z]+$/.test(repo);
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "github-chosen-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

it("keeps sessions' and projects' choices apart, across a restart", async () => {
  const path = join(dir, "chips.json");
  const chosen = new Chosen(path);
  chosen.setSession("s1", ["orbit/api"], NOW);
  chosen.setProject("/srv/orbit", [], NOW);
  expect(chosen.seen("s2", NOW)).toBe(false);
  await chosen.save();
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual({
    version: 1,
    sessions: { s1: { repos: ["orbit/api"], at: NOW } },
    projects: { "/srv/orbit": { repos: [], at: NOW } },
  });

  const again = new Chosen(path);
  await again.load(NOW, valid);
  expect(again.ofSession("s1")).toEqual(["orbit/api"]);
  expect(again.ofProject("/srv/orbit")).toEqual([]);
  expect(again.ofSession("/srv/orbit")).toBeNull();
  expect(again.ofProject("s1")).toBeNull();
});

it("reads a file that is not what it should be as no choices, and drops a choice that names no repository", async () => {
  const path = join(dir, "chips.json");
  await writeFile(path, "not json");
  const broken = new Chosen(path);
  await broken.load(NOW, valid);
  expect(broken.ofSession("s1")).toBeNull();

  await writeFile(
    path,
    JSON.stringify({
      sessions: {
        s1: { repos: ["orbit/api"], at: NOW },
        s2: { repos: ["../x"], at: NOW },
        s3: { repos: "orbit/api", at: NOW },
        s4: { repos: [], at: "today" },
      },
      projects: null,
    }),
  );
  const read = new Chosen(path);
  await read.load(NOW, valid);
  expect(["s1", "s2", "s3", "s4"].map((one) => read.ofSession(one))).toEqual([
    ["orbit/api"],
    null,
    null,
    null,
  ]);
});

it("lets go of a choice not used for a month, and of the oldest past the cap", () => {
  const chosen = new Chosen(join(dir, "chips.json"));
  chosen.setSession("old", [], NOW);
  chosen.setSession("used", [], NOW);
  chosen.seen("used", NOW + KEPT_CHOSEN_MS - 1);
  chosen.prune(NOW + KEPT_CHOSEN_MS);
  expect(chosen.ofSession("old")).toBeNull();
  expect(chosen.ofSession("used")).toEqual([]);

  for (let n = 0; n < MAX_CHOSEN; n++) {
    chosen.setSession(`s${n}`, [], NOW + KEPT_CHOSEN_MS + n);
  }
  expect(chosen.ofSession("used")).toBeNull();
  expect(chosen.ofSession("s0")).toEqual([]);
});

it("keeps the choice of a session that runs for longer than a month, marking it once a day", () => {
  const chosen = new Chosen(join(dir, "chips.json"));
  chosen.setSession("long", ["orbit/api"], NOW);
  chosen.setSession("gone", [], NOW);
  expect(chosen.using(["long", "nobody"], NOW + FRESH_CHOSEN_MS - 1)).toBe(
    false,
  );
  let at = NOW;
  while (at < NOW + KEPT_CHOSEN_MS) {
    at += FRESH_CHOSEN_MS;
    expect(chosen.using(["long"], at)).toBe(true);
  }
  chosen.prune(at);
  expect(chosen.ofSession("long")).toEqual(["orbit/api"]);
  expect(chosen.ofSession("gone")).toBeNull();
});
