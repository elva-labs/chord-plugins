import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { PullRef } from "./address.js";
import { FakeClock, pull, settle } from "./fake.test-helper.js";
import type { Check, Pull } from "./pulls.js";
import { KEPT_SESSION_MS } from "./store.js";
import {
  END_MS,
  GAP_MS,
  HOUR_MS,
  INSTRUCTIONS_MAX,
  PER_HOUR,
  Watches,
} from "./watches.js";

const PROJECT = "/srv/orbit";
const REF: PullRef = {
  host: "github.com",
  owner: "orbit",
  name: "api",
  number: 42,
};
const KEY = "github.com/orbit/api#42";
const KEPT = "Fix failing checks.";
const fail = (name: string): Check => ({ name, bucket: "fail" });
const pass = (name: string): Check => ({ name, bucket: "pass" });

const made: string[] = [];
const open: Watches[] = [];
afterEach(async () => {
  // A write on its way finishes before its folder goes.
  await Promise.all(open.splice(0).map((one) => one.save()));
  for (const dir of made.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** Watches over a file of their own, with what they say written down. */
function watches(path?: string, clock = new FakeClock()) {
  let file = path;
  if (file === undefined) {
    const dir = mkdtempSync(join(tmpdir(), "github-watches-"));
    made.push(dir);
    file = join(dir, "watches.json");
  }
  const kept = new Watches(clock, file);
  open.push(kept);
  const tells: { id: string; session: string; text: string }[] = [];
  const notes: [string, string][] = [];
  const changed: string[] = [];
  let refuse = false;
  kept.attach({
    tell: (session, text) => {
      if (refuse) throw new Error("no");
      const id = `t${tells.length + 1}`;
      tells.push({ id, session, text });
      return id;
    },
    notify: (_project, session, text) => notes.push([session, text]),
    changed: (_project, session) => changed.push(session),
  });
  return {
    kept,
    clock,
    file,
    tells,
    notes,
    changed,
    refusing(on: boolean) {
      refuse = on;
    },
  };
}

/** A watch on #42 for "ada", read once as it is, and ready to tell. */
function started(over: Partial<Pull> = {}, instructions: string | null = KEPT) {
  const at = watches();
  at.kept.start("ada", PROJECT, REF, instructions, "user", at.clock.now());
  at.kept.ready();
  at.kept.read(pull(over), "ada");
  return at;
}

it("tells a session once when a check fails, with the instructions, and once it has it tells the next", async () => {
  const at = started({ checks: [pass("test")] });
  expect(at.tells).toEqual([]);

  at.kept.read(pull({ headOid: "d4", checks: [fail("test")] }), "ada");
  expect(at.tells).toEqual([
    {
      id: "t1",
      session: "ada",
      text: [
        "#42 in orbit/api: a check failed on the latest push, test (1 of 1).",
        "Read it with gh pr checks 42 --repo orbit/api.",
        `Instructions given with this watch: ${KEPT}`,
      ].join("\n"),
    },
  ]);
  at.kept.read(pull({ headOid: "d4", checks: [fail("test")] }), "ada");
  expect(at.tells).toHaveLength(1);

  // A line on its way is waited for.
  at.kept.read(pull({ headOid: "e5", checks: [pass("test")] }), "ada");
  expect(at.tells).toHaveLength(1);
  at.kept.told("t1", "ada", "delivered");
  expect(at.tells).toHaveLength(1);
  await at.clock.move(GAP_MS);
  expect(at.tells[1]?.text.split("\n")[0]).toBe(
    "#42 in orbit/api: its one check passed.",
  );
});

it("tells what already needs action at once when a watch starts", () => {
  const at = started({ checks: [fail("lint")], mergeable: "CONFLICTING" });
  expect(at.tells[0]?.text.split("\n")).toEqual([
    "#42 in orbit/api: it conflicts with main now, and a check failed on the latest push, lint (1 of 1).",
    "Read it with gh pr view 42 --repo orbit/api.",
    `Instructions given with this watch: ${KEPT}`,
  ]);
});

it("ends the watch on the merge, told once without the instructions, and shows it on the mark for a while", async () => {
  const at = started();
  at.kept.read(
    pull({ state: "MERGED", mergedBy: { login: "ada", who: "Ada" } }),
    "ada",
  );
  expect(at.tells.map((one) => one.text)).toEqual([
    "#42 in orbit/api was merged into main by you. The watch on it has ended.",
  ]);
  // Ended, the pull request is not read for the watch any more, though
  // the end is still to be told.
  expect(at.kept.keys().size).toBe(0);
  expect(at.kept.of("ada", KEY)).toBeNull();
  expect(at.kept.endOf("ada")).toBeNull();

  at.kept.told("t1", "ada", "delivered");
  expect(at.kept.endOf("ada")).toEqual({
    number: 42,
    kind: "merged",
    base: "main",
  });
  expect(at.changed).toContain("ada");
  await at.clock.move(END_MS);
  expect(at.kept.endOf("ada")).toBeNull();

  at.kept.read(pull({ state: "MERGED" }), "ada");
  expect(at.tells).toHaveLength(1);
});

it("ends the watch on a close, by whom", () => {
  const at = started();
  at.kept.read(
    pull({ state: "CLOSED", closedBy: { login: "maria", who: "Maria Lind" } }),
    "ada",
  );
  expect(at.tells[0]?.text).toBe(
    "#42 in orbit/api was closed by Maria Lind. The watch on it has ended.",
  );
  at.kept.told("t1", "ada", "delivered");
  expect(at.kept.endOf("ada")?.kind).toBe("closed");
});

it("lets go of a watch whose pull request is merged when first read, telling nothing", () => {
  const at = watches();
  at.kept.start("ada", PROJECT, REF, null, "agent", at.clock.now());
  at.kept.ready();
  at.kept.read(pull({ state: "MERGED" }), "ada");
  expect(at.tells).toEqual([]);
  expect(at.kept.watched("ada")).toEqual([]);
});

it("stops when the user stops it, and tells nothing more", () => {
  const at = started();
  expect(at.kept.stop("ada", KEY)).toBe(true);
  expect(at.kept.stop("ada", KEY)).toBe(false);
  at.kept.read(pull({ checks: [fail("test")] }), "ada");
  expect(at.tells).toEqual([]);
});

it("keeps what a session away could not take, and tells it in one line once it is back", async () => {
  const at = started({ checks: [pass("test")] });
  at.kept.read(pull({ headOid: "d4", checks: [fail("test")] }), "ada");
  at.kept.told("t1", "ada", "away");
  await at.clock.move(GAP_MS);
  at.kept.read(
    pull({
      headOid: "d4",
      checks: [fail("test")],
      reviews: [
        {
          login: "maria",
          who: "Maria Lind",
          state: "APPROVED",
          at: 1,
          comments: 0,
          bot: false,
        },
      ],
    }),
    "ada",
  );
  expect(at.tells).toHaveLength(1);

  at.kept.back("ada");
  expect(at.tells[1]?.text.split("\n")[0]).toBe(
    "#42 in orbit/api: a check failed on the latest push, test (1 of 1), and Maria Lind approved.",
  );
  at.kept.told("t2", "ada", "delivered");
  at.kept.back("ada");
  expect(at.tells).toHaveLength(2);
});

it("puts a line the app refused, or could not tell, on the row instead", () => {
  const at = started({ checks: [pass("test")] });
  at.kept.read(pull({ headOid: "d4", checks: [fail("test")] }), "ada");
  at.kept.told("t1", "ada", "refused");
  expect(at.notes).toEqual([
    [
      "ada",
      "#42 in orbit/api: a check failed on the latest push, test (1 of 1).",
    ],
  ]);

  at.refusing(true);
  at.kept.read(pull({ headOid: "e5", checks: [fail("test")] }), "ada");
  expect(at.notes).toHaveLength(1);
});

it("puts a line for a gone session on its row and ends its watches, so nothing more is told or read for it", async () => {
  const at = started({ checks: [pass("test")] });
  at.kept.start(
    "ada",
    PROJECT,
    { ...REF, number: 43 },
    null,
    "user",
    at.clock.now(),
  );
  at.kept.read(pull({ headOid: "d4", checks: [fail("test")] }), "ada");
  at.kept.told("t1", "ada", "gone");
  expect(at.notes).toEqual([
    [
      "ada",
      "#42 in orbit/api: a check failed on the latest push, test (1 of 1).",
    ],
  ]);
  expect(at.kept.watched("ada")).toEqual([]);
  expect(at.kept.keys().size).toBe(0);
  expect(at.changed).toContain("ada");

  await at.clock.move(GAP_MS);
  at.kept.read(pull({ headOid: "e5", checks: [fail("lint")] }), "ada");
  expect(at.tells).toHaveLength(1);
  expect(at.notes).toHaveLength(1);

  await at.kept.save();
  const again = watches(at.file);
  await again.kept.load(again.clock.now());
  expect(again.kept.watched("ada")).toEqual([]);
});

it("takes a kept pull request as first seen when what was looked at is unsound, and drops events it cannot tell", async () => {
  const at = watches();
  const looked = {
    state: "OPEN",
    settled: { head: 7, result: "fail" },
    reviews: [],
    comments: 0,
    mergeable: null,
    baseOid: "",
  };
  await writeFile(
    at.file,
    JSON.stringify({
      version: 1,
      sessions: {
        ada: {
          seen: at.clock.now(),
          pulls: {
            [KEY]: {
              project: PROJECT,
              ref: REF,
              instructions: null,
              since: 1,
              by: "user",
              looked,
              pending: [
                { kind: "passed", total: 2 },
                { kind: "failed", names: "test", total: 1 },
                { kind: "review", who: null },
                "nonsense",
              ],
              ended: null,
            },
          },
        },
      },
    }),
  );
  await at.kept.load(at.clock.now());
  const kept = at.kept.of("ada", KEY);
  expect(kept?.looked).toBeNull();
  expect(kept?.pending).toEqual([{ kind: "passed", total: 2 }]);

  // What was kept and sound is told; read again, the pull request is
  // taken as first seen: a failing check is told once, and nothing throws.
  at.kept.ready();
  expect(at.tells[0]?.text.split("\n")[0]).toBe(
    "#42 in orbit/api: all 2 checks passed.",
  );
  at.kept.told("t1", "ada", "delivered");
  await at.clock.move(GAP_MS);
  expect(() =>
    at.kept.read(pull({ checks: [fail("test")] }), "ada"),
  ).not.toThrow();
  expect(at.tells[1]?.text.split("\n")[0]).toBe(
    "#42 in orbit/api: a check failed on the latest push, test (1 of 1).",
  );
});

it("tells a busy terminal's held line again with what came since, in its place, and lets the replaced one drop", async () => {
  const at = started({ checks: [pass("test")] });
  at.kept.read(pull({ headOid: "d4", checks: [fail("test")] }), "ada");
  at.kept.told("t1", "ada", "held");
  await at.clock.move(GAP_MS);
  at.kept.read(
    pull({ headOid: "d4", checks: [fail("test")], mergeable: "CONFLICTING" }),
    "ada",
  );
  expect(at.tells[1]?.text.split("\n")[0]).toBe(
    "#42 in orbit/api: it conflicts with main now, and a check failed on the latest push, test (1 of 1).",
  );
  at.kept.told("t1", "ada", "dropped");
  expect(at.notes).toEqual([]);
  at.kept.told("t2", "ada", "held");
  at.kept.told("t2", "ada", "delivered");
  expect(at.notes).toEqual([]);
  expect(at.kept.watched("ada")[0]?.[1].pending).toEqual([]);
});

it("puts a held line that was never typed on the row", () => {
  const at = started({ checks: [pass("test")] });
  at.kept.read(pull({ headOid: "d4", checks: [fail("test")] }), "ada");
  at.kept.told("t1", "ada", "held");
  at.kept.told("t1", "ada", "dropped");
  expect(at.notes).toHaveLength(1);
  expect(at.kept.watched("ada")[0]?.[1].pending).toEqual([]);
});

it("tells a session at least ten seconds apart and twelve times an hour at most", async () => {
  const at = started({ checks: [pass("test")] });
  const flip = (n: number) =>
    pull({
      headOid: `h${n}`,
      checks: [n % 2 === 0 ? pass("test") : fail("test")],
    });
  let n = 1;
  for (; n <= PER_HOUR; n++) {
    at.kept.read(flip(n), "ada");
    at.kept.told(`t${n}`, "ada", "delivered");
    expect(at.tells).toHaveLength(n);
    await at.clock.move(GAP_MS - 1);
    at.kept.read(flip(++n), "ada");
    expect(at.tells).toHaveLength(n - 1);
    await at.clock.move(1);
    expect(at.tells).toHaveLength(n);
    at.kept.told(`t${n}`, "ada", "delivered");
    await at.clock.move(GAP_MS);
  }
  expect(at.tells).toHaveLength(PER_HOUR);
  at.kept.read(flip(n), "ada");
  expect(at.tells).toHaveLength(PER_HOUR);
  await at.clock.move(HOUR_MS);
  expect(at.tells).toHaveLength(PER_HOUR + 1);
});

it("tells the notices of several pull requests in one line", () => {
  const at = watches();
  const other = { ...REF, number: 45 };
  at.kept.start("ada", PROJECT, REF, KEPT, "user", 1);
  at.kept.start("ada", PROJECT, other, null, "agent", 2);
  at.kept.read(pull({ checks: [pass("test")] }), "ada");
  at.kept.read(pull({ number: 45, checks: [pass("test")] }), "ada");
  at.kept.read(pull({ headOid: "d4", checks: [fail("test")] }), "ada");
  at.kept.read(pull({ number: 45, mergeable: "CONFLICTING" }), "ada");
  expect(at.tells).toEqual([]);
  at.kept.ready();
  expect(at.tells.map((one) => one.text)).toEqual([
    [
      "#42 in orbit/api: a check failed on the latest push, test (1 of 1).",
      "Read it with gh pr checks 42 --repo orbit/api.",
      `Instructions given with this watch: ${KEPT}`,
      "",
      "#45 in orbit/api: it conflicts with main now.",
      "See gh pr view 45 --repo orbit/api --json mergeable,files.",
    ].join("\n"),
  ]);
});

it("keeps watches and what is still to tell across a restart, and tells it once the app is there", async () => {
  const first = started({ checks: [pass("test")] });
  first.kept.read(pull({ headOid: "d4", checks: [fail("test")] }), "ada");
  // The plugin goes before the app says what came of the line.
  await first.kept.save();

  const second = watches(first.file);
  await second.kept.load(second.clock.now());
  expect(second.kept.of("ada", KEY)).toMatchObject({
    project: PROJECT,
    ref: REF,
    instructions: KEPT,
    by: "user",
  });
  // What changed while it was away is told as one notice, with what was
  // never told before it.
  second.kept.read(
    pull({ headOid: "d4", checks: [fail("test")], mergeable: "CONFLICTING" }),
    "ada",
  );
  expect(second.tells).toEqual([]);
  second.kept.ready();
  expect(second.tells[0]?.text.split("\n")[0]).toBe(
    "#42 in orbit/api: it conflicts with main now, and a check failed on the latest push, test (1 of 1).",
  );
  second.kept.read(
    pull({ headOid: "d4", checks: [fail("test")], mergeable: "CONFLICTING" }),
    "ada",
  );
  expect(second.tells).toHaveLength(1);
});

it("lets go of a session not seen running for a month", async () => {
  const at = started();
  at.kept.prune(at.clock.now() + KEPT_SESSION_MS - 1, []);
  expect(at.kept.watched("ada")).toHaveLength(1);
  at.kept.prune(at.clock.now() + KEPT_SESSION_MS, []);
  expect(at.kept.watched("ada")).toHaveLength(0);
  await settle();
});

it("refuses instructions too long for a notice", () => {
  const at = watches();
  expect(() =>
    at.kept.start(
      "ada",
      PROJECT,
      REF,
      "x".repeat(INSTRUCTIONS_MAX + 1),
      "user",
      1,
    ),
  ).toThrow(/2048 bytes/);
  expect(at.kept.watched("ada")).toEqual([]);
});
