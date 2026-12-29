import { mkdtempSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import type { PullRef } from "./address.js";
import {
  FakeClock,
  pull,
  settle,
  queue,
  removed,
  cancelled,
  manual,
  merged,
  queueCheck,
  queueCommit,
  node,
  REPO,
} from "./fake.test-helper.js";
import { pullOf, type Check, type Pull } from "./pulls.js";
import { KEPT_SESSION_MS } from "./store.js";
import {
  GAP_MS,
  HOUR_MS,
  INSTRUCTIONS_MAX,
  PER_HOUR,
  TEXT_MAX,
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
        '#42 in orbit/api: a check failed on the latest push, "test" (1 of 1).',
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
    '#42 in orbit/api: it conflicts with main now, and a check failed on the latest push, "lint" (1 of 1).',
    "Read it with gh pr view 42 --repo orbit/api.",
    `Instructions given with this watch: ${KEPT}`,
  ]);
});

it("ends the watch on the merge, told once without the instructions", async () => {
  const at = started();
  at.kept.read(pull({ state: "MERGED", mergedBy: { login: "ada" } }), "ada");
  expect(at.tells.map((one) => one.text)).toEqual([
    "#42 in orbit/api was merged into main by you. The watch on it has ended.",
  ]);
  // Ended, the pull request is not read for the watch any more, though
  // the end is still to be told.
  expect(at.kept.keys().size).toBe(0);
  expect(at.kept.of("ada", KEY)).toBeNull();

  at.kept.told("t1", "ada", "delivered");
  expect(at.changed).toContain("ada");

  at.kept.read(pull({ state: "MERGED" }), "ada");
  expect(at.tells).toHaveLength(1);
});

it("ends the watch on a close, by whom", () => {
  const at = started();
  at.kept.read(pull({ state: "CLOSED", closedBy: { login: "mlind" } }), "ada");
  expect(at.tells[0]?.text).toBe(
    "#42 in orbit/api was closed by mlind. The watch on it has ended.",
  );
  at.kept.told("t1", "ada", "delivered");
  expect(at.kept.of("ada", KEY)).toBeNull();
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
          login: "mlind",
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
    '#42 in orbit/api: a check failed on the latest push, "test" (1 of 1), and mlind approved.',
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
      '#42 in orbit/api: a check failed on the latest push, "test" (1 of 1).',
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
      '#42 in orbit/api: a check failed on the latest push, "test" (1 of 1).',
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
    '#42 in orbit/api: a check failed on the latest push, "test" (1 of 1).',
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
    '#42 in orbit/api: it conflicts with main now, and a check failed on the latest push, "test" (1 of 1).',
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
      '#42 in orbit/api: a check failed on the latest push, "test" (1 of 1).',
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
    '#42 in orbit/api: it conflicts with main now, and a check failed on the latest push, "test" (1 of 1).',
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

function queued(nodes: unknown[], over: Record<string, unknown> = {}) {
  return pullOf(REPO, queue(nodes, over))!;
}

it("catches up from a saved watch with no queue fields, keeps pending removals and tells each only once", async () => {
  const first = started();
  await first.kept.written();
  const second = watches(first.file);
  await second.kept.load(second.clock.now());
  const old = { ...manual, id: "old", createdAt: "2026-11-19T10:30:00Z" };
  const both = queued([old, cancelled, manual]);
  second.kept.read(both, "ada");
  await second.kept.written();
  const third = watches(first.file);
  await third.kept.load(third.clock.now());
  third.kept.read(both, "ada");
  third.kept.ready();
  const line = third.tells[0]?.text;
  expect(line).toContain(
    "GitHub removed it from the merge queue (failed_checks). It is not in main. Queue run 52010733452 was cancelled.",
  );
  expect(line).toContain('"CI passed" failed.');
  expect(line).toContain(
    "gh run view 52010733452 --repo orbit/api --log-failed",
  );
  expect(line?.match(/removed it from the merge queue manually/g)).toHaveLength(
    1,
  );
  third.kept.told("t1", "ada", "delivered");
  await third.kept.written();
  const last = watches(first.file);
  await last.kept.load(last.clock.now());
  last.kept.ready();
  last.kept.read(both, "ada");
  expect(last.tells).toEqual([]);
  last.kept.read(
    queued([cancelled, manual, removed], { isInMergeQueue: true }),
    "ada",
  );
  expect(last.tells[0]?.text).toContain("Queue run 52461900071 failed");
  expect(last.tells[0]?.text).not.toContain("manually");
  expect(last.tells[0]?.text).toContain("back in the merge queue");
});

it("reports manual removal without blaming checks, even on the same head and in the same second", async () => {
  const at = started();
  at.kept.read(queued([manual]), "ada");
  expect(at.tells[0]?.text).toBe(
    [
      "#42 in orbit/api: someone removed it from the merge queue manually. It is not in main.",
      "Read it with gh pr view 42 --repo orbit/api.",
      "Instructions given with this watch: Fix failing checks.",
    ].join("\n"),
  );
  at.kept.told("t1", "ada", "delivered");
  await at.clock.move(GAP_MS);
  at.kept.read(queued([manual, { ...manual, id: "again" }]), "ada");
  expect(at.tells[1]?.text).toBe(at.tells[0]?.text);
});

it("uses only the removal's merge group and quotes its failed jobs safely", () => {
  const at = started();
  at.kept.read(
    queued(
      [
        {
          ...removed,
          beforeCommit: queueCommit(
            queueCheck("unrelated", "FAILURE", 1, "FAILURE", "push"),
            queueCheck('lint\n"$()', "FAILURE", 2),
            queueCheck("green", "SUCCESS", 2),
          ),
        },
      ],
      { baseRefName: "release" },
    ),
    "ada",
  );
  expect(at.tells[0]?.text).toContain(
    'It is not in release. Queue run 2 failed on "lint ()".',
  );
  expect(at.tells[0]?.text).not.toMatch(/unrelated|green/);
});

it("reports a removal even when the queue commit is gone, without guessing a run", () => {
  const at = started();
  at.kept.read(queued([{ ...removed, beforeCommit: null }]), "ada");
  expect(at.tells[0]?.text).toContain(
    "removed it from the merge queue (failed_checks). It is not in main.",
  );
  expect(at.tells[0]?.text).not.toContain("gh run");
});

it("keeps the auto-merge qualification when a passing notice waits across a restart", async () => {
  const first = started();
  first.kept.read(
    queued([], {
      ...node({ number: 42, checks: [{ name: "test" }] }),
      autoMergeRequest: { enabledAt: "2026-12-29T06:08:17Z" },
    }),
    "ada",
  );
  await first.kept.written();
  const next = watches(first.file);
  await next.kept.load(next.clock.now());
  next.kept.ready();
  expect(next.tells[0]?.text).toContain(
    "its one check passed. Auto-merge is on and it has not merged yet.",
  );
});

it("does not describe a pending pass as still queued after removal, and folds a later merge over both", async () => {
  const at = watches();
  at.kept.start("ada", PROJECT, REF, null, "user", at.clock.now());
  at.kept.read(queued([]), "ada");
  const checks = node({ number: 42, checks: [{ name: "test" }] });
  at.kept.read(queued([], { ...checks, isInMergeQueue: true }), "ada");
  at.kept.read(queued([removed], checks), "ada");
  at.kept.ready();
  expect(at.tells[0]?.text).toContain("removed it");
  expect(at.tells[0]?.text).not.toContain("is in the merge queue");
  at.kept.told("t1", "ada", "held");
  await at.clock.move(GAP_MS);
  at.kept.read(
    queued([removed, merged], { state: "MERGED", mergedAt: merged.createdAt }),
    "ada",
  );
  expect(at.tells[1]?.text).toBe(
    "#42 in orbit/api was merged into main. The watch on it has ended.",
  );
});

it("waits for the first read before replaying a removal that a merge may have overtaken", async () => {
  const at = started();
  at.kept.read(queued([removed]), "ada");
  await at.kept.written();
  const next = watches(at.file);
  await next.kept.load(next.clock.now());
  next.kept.ready();
  next.kept.read(
    queued([removed, merged], { state: "MERGED", mergedAt: merged.createdAt }),
    "ada",
  );
  expect(next.tells.map((one) => one.text)).toEqual([
    "#42 in orbit/api was merged into main. The watch on it has ended.",
  ]);
});

it("delivers a backlog of queue failures within the app's byte limit without losing any", async () => {
  const at = started({}, "a".repeat(INSTRUCTIONS_MAX));
  at.kept.read(
    queued(
      Array.from({ length: 5 }, (_, i) => ({
        ...removed,
        id: String(i),
        beforeCommit: queueCommit(
          ...["a", "b", "c"].map((job) =>
            queueCheck(job + "試".repeat(58), "FAILURE", 100 + i),
          ),
        ),
      })),
    ),
    "ada",
  );
  for (const { id, text } of at.tells) {
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(TEXT_MAX);
    at.kept.told(id, "ada", "delivered");
    await at.clock.move(GAP_MS);
  }
  expect(at.tells.flatMap((one) => one.text.match(/gh run view \d+/g))).toEqual(
    [100, 101, 102, 103, 104].map((id) => "gh run view " + id),
  );
});

it("waits for the merge when already_merged arrives one second before it on chord #1168", () => {
  const at = started();
  const event = {
    id: "removal-5",
    createdAt: "2026-12-27T22:51:19Z",
    reason: "already_merged",
    beforeCommit: null,
  };
  at.kept.read(queued([event]), "ada");
  expect(at.tells).toEqual([]);
  at.kept.read(
    queued([event], { state: "MERGED", mergedAt: "2026-12-27T22:51:20Z" }),
    "ada",
  );
  expect(at.tells.map((one) => one.text)).toEqual([
    "#42 in orbit/api was merged into main. The watch on it has ended.",
  ]);
});

it("keeps a removal in the watch's first second and skips the preceding second", () => {
  const at = watches();
  at.kept.start(
    "ada",
    PROJECT,
    REF,
    null,
    "user",
    Date.parse(removed.createdAt) + 789,
  );
  at.kept.ready();
  at.kept.read(
    queued([{ ...manual, createdAt: "2026-12-29T06:38:10Z" }, removed]),
    "ada",
  );
  expect(at.tells[0]?.text).toContain("Queue run 52461900071 failed");
  expect(at.tells[0]?.text).not.toContain("manually");
});

it.each([null, "", "unexpected\ntext"])(
  "keeps a removal with reason %j across a restart and reads past unreadable entries",
  async (reason) => {
    const at = watches();
    at.kept.start("ada", PROJECT, REF, null, "user", at.clock.now());
    const nodes = [
      null,
      { ...cancelled, id: null },
      { ...manual, reason, beforeCommit: null },
      { ...manual, createdAt: "invalid" },
      removed,
    ];
    at.kept.read(
      queued([], { removals: { nodes, pageInfo: { endCursor: "next" } } }),
      "ada",
    );
    await at.kept.written();
    const next = watches(at.file);
    await next.kept.load(next.clock.now());
    next.kept.read(queued([]), "ada");
    next.kept.ready();
    const line = next.tells[0]?.text;
    expect(line).toContain(
      "GitHub removed it from the merge queue. It is not in main.",
    );
    expect(line).toContain("Queue run 52461900071 failed");
    expect(line?.match(/removed it from the merge queue/g)).toHaveLength(2);
    expect(next.kept.keys().get(KEY)?.queueFrom.after).toBe("next");
  },
);

it("continues after an entirely unreadable page without reporting a removal", () => {
  const at = started();
  at.kept.read(
    queued([], {
      removals: {
        nodes: [null, { ...removed, id: null }],
        pageInfo: { endCursor: "next" },
      },
    }),
    "ada",
  );
  expect(at.tells).toEqual([]);
  expect(at.kept.keys().get(KEY)?.queueFrom.after).toBe("next");
});

it("names a failed job even when the remaining jobs were cancelled", () => {
  const at = started();
  const beforeCommit = queueCommit(
    queueCheck("unrelated", "CANCELLED", 10, "CANCELLED"),
    queueCheck("lint", "FAILURE", 11, "CANCELLED"),
    queueCheck("tests", "CANCELLED", 11, "CANCELLED"),
  );
  at.kept.read(queued([{ ...removed, beforeCommit }]), "ada");
  const line = at.tells[0]?.text;
  expect(line).toContain('Queue run 11 was cancelled. "lint" failed.');
  expect(line).toContain("gh run view 11 --repo orbit/api --log-failed");
  expect(line).not.toMatch(/unrelated|tests/);
});

it("reads from the earliest of two watches on the same pull request in either order", () => {
  for (const order of [
    ["early", "late"],
    ["late", "early"],
  ]) {
    const at = watches();
    for (const id of order) {
      at.kept.start(id, PROJECT, REF, null, "user", at.clock.now());
      at.kept.read(queued([]), "ada");
      const atRemoval = id === "early" ? manual : removed;
      at.kept.of(id, KEY)!.looked!.removed = {
        at: Date.parse(atRemoval.createdAt),
        ids: [atRemoval.id],
        cursor: id,
      };
    }
    expect(at.kept.keys().get(KEY)?.queueFrom).toEqual({
      since: Date.parse(manual.createdAt),
      after: "early",
    });
    at.kept.ready();
    at.kept.read(queued([removed]), "ada");
    expect(at.tells.map((one) => one.session)).toEqual(["early"]);
  }
});
