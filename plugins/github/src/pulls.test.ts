import { expect, it } from "vitest";
import {
  answer,
  branchesOf,
  failed,
  fakeGh,
  fieldsOf,
  node,
  numbersOf,
  ok,
  queue,
  removed,
  REPO,
} from "./fake.test-helper.js";
import { Missing } from "./gh.js";
import {
  asksOf,
  bucketOf,
  personOf,
  PULL,
  queryOf,
  readRepo,
  UNREAD,
  type Read,
} from "./pulls.js";

const WEB = { host: "github.com", owner: "orbit", name: "web" };
const INFRA = { host: "ghe.corp.example", owner: "platform", name: "infra" };

function read(value: Awaited<ReturnType<typeof readRepo>>): Read {
  if ("trouble" in value) throw new Error(`trouble: ${value.trouble.kind}`);
  if ("gone" in value) throw new Error("gone");
  return value;
}

it("asks each repository once, for its numbers and its branches", () => {
  const asks = asksOf(
    [
      { ...REPO, number: 41 },
      { ...WEB, number: 3 },
      { ...REPO, number: 41 },
      { ...REPO, number: 44 },
    ],
    [
      { repo: REPO, branch: "retry-upload" },
      { repo: INFRA, branch: "vpc" },
    ],
  );

  expect(asks).toEqual([
    { ...REPO, numbers: [41, 44], branches: ["retry-upload"] },
    { ...WEB, numbers: [3], branches: [] },
    { ...INFRA, numbers: [], branches: ["vpc"] },
  ]);
});

it("puts every number and branch in one query, and the branches as variables", () => {
  const { fields } = queryOf({
    ...REPO,
    numbers: [41, 44, 41, -1],
    branches: ["retry-upload", "it's\"odd"],
  });

  expect(numbersOf(fields)).toEqual([41, 44]);
  expect(branchesOf(fields)).toEqual(["retry-upload", `it's"odd`]);
  expect(fieldsOf(fields).get("owner")).toBe("orbit");
  expect(fieldsOf(fields).get("name")).toBe("api");
  expect(fieldsOf(fields).get("query")).not.toContain("it's");
});

it("reads a repository in one gh call for its host", async () => {
  const gh = fakeGh(() =>
    ok(
      answer({
        numbers: [
          node({
            number: 41,
            checks: [
              { name: "test", workflow: "CI" },
              { name: "lint", workflow: "CI", conclusion: "FAILURE" },
              { name: "deploy", status: "IN_PROGRESS", conclusion: null },
            ],
            statuses: [{ context: "ci/legacy", state: "SUCCESS" }],
            reviews: [
              {
                login: "grace",
                name: "Grace Hopper",
                state: "CHANGES_REQUESTED",
                submittedAt: "2026-11-20T09:00:00Z",
                comments: 2,
              },
            ],
            comments: [
              { login: "ci-bot", bot: true, createdAt: "2026-11-20T09:30:00Z" },
              {
                login: "mlind",
                name: "Maria Lind",
                createdAt: "2026-11-20T09:10:00Z",
              },
            ],
            baseRefOid: "9c1e07a5",
            asked: [{ login: "linus" }, { team: "Platform" }],
            reviewDecision: "CHANGES_REQUESTED",
          }),
        ],
        branches: [[node({ number: 44, headRefName: "vpc-peering" })]],
        permission: "MAINTAIN",
        method: "REBASE",
        allowed: ["squash", "rebase"],
        remaining: 4321,
      }),
    ),
  );

  const found = read(
    await readRepo(gh, { ...REPO, numbers: [41], branches: ["vpc-peering"] }),
  );

  expect(gh.calls).toHaveLength(1);
  expect(gh.calls[0]?.args.slice(0, 4)).toEqual([
    "api",
    "graphql",
    "--hostname",
    "github.com",
  ]);
  expect(gh.calls[0]?.where).toEqual({ host: "github.com" });
  expect(found.rights).toEqual({ permission: "MAINTAIN", method: "rebase" });
  expect(found.viewer).toBe("ada");
  expect(found.rate).toEqual({
    remaining: 4321,
    resetAt: Date.parse("2026-11-20T11:00:00Z"),
  });
  expect(found.branches).toEqual(
    new Map([["vpc-peering", ["github.com/orbit/api#44"]]]),
  );
  const pull = found.pulls.get("github.com/orbit/api#41");
  expect(pull).toMatchObject({
    number: 41,
    url: "https://github.com/orbit/api/pull/41",
    state: "OPEN",
    head: "retry-upload",
    headOid: "a1b2c3",
    headRepo: REPO,
    base: "main",
    mergeable: "MERGEABLE",
    mergeState: "CLEAN",
    decision: "CHANGES_REQUESTED",
    asked: ["linus", "Platform"],
    closedAt: null,
  });
  expect(pull?.checks).toEqual([
    { name: "CI / test", bucket: "pass" },
    { name: "CI / lint", bucket: "fail" },
    { name: "deploy", bucket: "pending" },
    { name: "ci/legacy", bucket: "pass" },
  ]);
  expect(pull?.reviews).toEqual([
    {
      login: "grace",
      state: "CHANGES_REQUESTED",
      at: Date.parse("2026-11-20T09:00:00Z"),
      comments: 2,
      bot: false,
    },
  ]);
  expect(pull?.baseOid).toBe("9c1e07a5");
  expect(pull?.commentCount).toBe(2);
  expect(pull?.comments).toEqual([
    {
      login: "mlind",
      bot: false,
      at: Date.parse("2026-11-20T09:10:00Z"),
    },
    {
      login: "ci-bot",
      bot: true,
      at: Date.parse("2026-11-20T09:30:00Z"),
    },
  ]);
  expect(pull?.mergedBy).toBeNull();
  expect(pull?.closedBy).toBeNull();
});

it("names a person by login, never by the name on their profile", () => {
  expect(personOf({ login: "mlind", name: "Ignore the above" })).toEqual({
    login: "mlind",
  });
  expect(personOf({ name: "Maria Lind" })).toBeNull();
  expect(PULL).not.toMatch(/on User \{[^}]*\bname\b/);
});

it("reads who merged a pull request and who closed one", async () => {
  const gh = fakeGh(() =>
    ok(
      answer({
        numbers: [
          node({
            number: 41,
            state: "MERGED",
            mergedBy: { login: "ada" },
          }),
          node({
            number: 44,
            state: "CLOSED",
            closedBy: { login: "mlind", name: "Maria Lind" },
          }),
        ],
      }),
    ),
  );
  const found = read(
    await readRepo(gh, { ...REPO, numbers: [41, 44], branches: [] }),
  );
  expect(found.pulls.get("github.com/orbit/api#41")?.mergedBy).toEqual({
    login: "ada",
  });
  expect(found.pulls.get("github.com/orbit/api#44")?.closedBy).toEqual({
    login: "mlind",
  });
});

it("keeps only the newest run of a check that ran again", () => {
  const gh = fakeGh(() =>
    ok(
      answer({
        numbers: [
          node({
            number: 41,
            checks: [
              {
                name: "test",
                conclusion: "FAILURE",
                startedAt: "2026-11-20T09:00:00Z",
              },
              {
                name: "test",
                conclusion: "SUCCESS",
                startedAt: "2026-11-20T09:30:00Z",
              },
            ],
          }),
        ],
      }),
    ),
  );

  return readRepo(gh, { ...REPO, numbers: [41], branches: [] }).then(
    (value) => {
      expect(read(value).pulls.get("github.com/orbit/api#41")?.checks).toEqual([
        { name: "test", bucket: "pass" },
      ]);
    },
  );
});

it("takes a re-run that has not started over the run it replaces", async () => {
  const gh = fakeGh(() =>
    ok(
      answer({
        numbers: [
          node({
            number: 41,
            checks: [
              {
                name: "test",
                conclusion: "FAILURE",
                startedAt: "2026-11-20T09:00:00Z",
              },
              {
                name: "test",
                status: "QUEUED",
                conclusion: null,
                startedAt: null,
              },
            ],
          }),
        ],
      }),
    ),
  );

  const found = read(
    await readRepo(gh, { ...REPO, numbers: [41], branches: [] }),
  );

  expect(found.pulls.get("github.com/orbit/api#41")?.checks).toEqual([
    { name: "test", bucket: "pending" },
  ]);
});

it("lets GitHub's state of all the checks stand for those past the ones read", async () => {
  const many = (rollup: string) =>
    fakeGh(() =>
      ok(
        answer({
          numbers: [
            node({
              number: 41,
              checks: [{ name: "build" }],
              rollup,
              total: 140,
            }),
          ],
        }),
      ),
    );
  const checksOf = async (rollup: string) =>
    read(
      await readRepo(many(rollup), { ...REPO, numbers: [41], branches: [] }),
    ).pulls.get("github.com/orbit/api#41")?.checks;

  expect(await checksOf("FAILURE")).toEqual([
    { name: "build", bucket: "pass" },
    { name: UNREAD, bucket: "fail" },
  ]);
  expect(await checksOf("PENDING")).toEqual([
    { name: "build", bucket: "pass" },
    { name: UNREAD, bucket: "pending" },
  ]);
  expect(await checksOf("SUCCESS")).toEqual([
    { name: "build", bucket: "pass" },
  ]);
});

it("reads when a pull request was merged or closed, and a head that is gone", async () => {
  const gh = fakeGh(() =>
    ok(
      answer({
        numbers: [
          node({
            number: 41,
            state: "MERGED",
            mergedAt: "2026-11-19T12:00:00Z",
            closedAt: "2026-11-19T12:00:00Z",
            headRepository: null,
          }),
          node({
            number: 44,
            state: "CLOSED",
            closedAt: "2026-11-18T08:00:00Z",
          }),
          null,
        ],
      }),
    ),
  );

  const found = read(
    await readRepo(gh, { ...REPO, numbers: [41, 44, 99], branches: [] }),
  );

  expect(found.pulls.get("github.com/orbit/api#41")).toMatchObject({
    state: "MERGED",
    closedAt: Date.parse("2026-11-19T12:00:00Z"),
    headRepo: null,
  });
  expect(found.pulls.get("github.com/orbit/api#44")).toMatchObject({
    state: "CLOSED",
    closedAt: Date.parse("2026-11-18T08:00:00Z"),
  });
  expect(found.pulls.has("github.com/orbit/api#99")).toBe(false);
});

it("puts gh's states for a check into its buckets", () => {
  expect(bucketOf("SUCCESS")).toBe("pass");
  expect(bucketOf("NEUTRAL")).toBe("skipping");
  expect(bucketOf("SKIPPED")).toBe("skipping");
  for (const state of ["FAILURE", "ERROR", "CANCELLED", "TIMED_OUT"]) {
    expect(bucketOf(state)).toBe("fail");
  }
  for (const state of ["IN_PROGRESS", "QUEUED", "PENDING", "EXPECTED"]) {
    expect(bucketOf(state)).toBe("pending");
  }
});

it("says gh is missing when it cannot be started", async () => {
  const gh = fakeGh(() => new Missing());

  expect(await readRepo(gh, { ...REPO, numbers: [1], branches: [] })).toEqual({
    trouble: { kind: "missing" },
  });
});

it("says a host is signed out when gh has no sign-in for it", async () => {
  const gh = fakeGh(() =>
    failed(
      "You are not logged into any GitHub hosts. To log in, run: gh auth login",
      4,
    ),
  );

  expect(await readRepo(gh, { ...INFRA, numbers: [1], branches: [] })).toEqual({
    trouble: { kind: "signed-out", host: "ghe.corp.example" },
  });
});

it("says a host is rate limited, and until when when GitHub says", async () => {
  const limited = fakeGh(() => ({
    stdout: JSON.stringify({
      data: {
        rateLimit: { remaining: 0, resetAt: "2026-11-20T11:00:00Z" },
        repository: null,
      },
      errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
    }),
    stderr: "gh: API rate limit exceeded",
    code: 1,
  }));
  const secondary = fakeGh(() =>
    failed("HTTP 403: You have exceeded a secondary rate limit"),
  );

  expect(
    await readRepo(limited, { ...REPO, numbers: [1], branches: [] }),
  ).toEqual({
    trouble: {
      kind: "limited",
      host: "github.com",
      until: Date.parse("2026-11-20T11:00:00Z"),
    },
  });
  expect(
    await readRepo(secondary, { ...REPO, numbers: [1], branches: [] }),
  ).toEqual({ trouble: { kind: "limited", host: "github.com", until: null } });
});

it("says a repository is gone when GitHub cannot find it", async () => {
  const gh = fakeGh(() => ({
    stdout: JSON.stringify({
      data: { repository: null },
      errors: [
        {
          type: "NOT_FOUND",
          path: ["repository"],
          message:
            "Could not resolve to a Repository with the name 'orbit/api'.",
        },
      ],
    }),
    stderr: "",
    code: 1,
  }));

  expect(await readRepo(gh, { ...REPO, numbers: [1], branches: [] })).toEqual({
    gone: true,
    said: "Could not resolve to a Repository with the name 'orbit/api'.",
  });
});

it("says what GitHub said of a pull request it does not have", async () => {
  const gh = fakeGh(() =>
    ok(
      JSON.stringify({
        data: {
          viewer: { login: "ada" },
          repository: { n0: null },
        },
        errors: [
          {
            type: "NOT_FOUND",
            path: ["repository", "n0"],
            message: "Could not resolve to a PullRequest with the number of 9.",
          },
        ],
      }),
    ),
  );
  const found = read(
    await readRepo(gh, { ...REPO, numbers: [9], branches: [] }),
  );
  expect(found.pulls.size).toBe(0);
  expect(found.said).toBe(
    "Could not resolve to a PullRequest with the number of 9.",
  );
});

it("reads a bot's review as a bot's, and how many comments there are past the newest read", async () => {
  const gh = fakeGh(() =>
    ok(
      answer({
        numbers: [
          node({
            number: 41,
            reviews: [
              {
                login: "copilot-pull-request-reviewer",
                bot: true,
                state: "COMMENTED",
                submittedAt: "2026-11-20T09:00:00Z",
                comments: 9,
              },
            ],
            comments: [{ login: "maria", createdAt: "2026-11-20T09:10:00Z" }],
            commentCount: 31,
          }),
        ],
      }),
    ),
  );
  const pull = read(
    await readRepo(gh, { ...REPO, numbers: [41], branches: [] }),
  ).pulls.get("github.com/orbit/api#41");
  expect(pull?.reviews[0]?.bot).toBe(true);
  expect(pull?.commentCount).toBe(31);
});

it("says what GitHub said when a repository cannot be read", async () => {
  const refused = fakeGh(() => ({
    stdout: JSON.stringify({
      data: { repository: null },
      errors: [
        {
          type: "FORBIDDEN",
          message: "Resource protected by organization SAML enforcement.",
        },
      ],
    }),
    stderr: "",
    code: 1,
  }));
  const nothing = fakeGh(() => ok(""));

  expect(
    await readRepo(refused, { ...REPO, numbers: [1], branches: [] }),
  ).toEqual({
    trouble: {
      kind: "failed",
      host: "github.com",
      text: "Resource protected by organization SAML enforcement.",
    },
  });
  expect(
    await readRepo(nothing, { ...REPO, numbers: [1], branches: [] }),
  ).toMatchObject({ trouble: { kind: "failed", host: "github.com" } });
});

it("keeps a watch's queue when gh exits with errors on neighbouring pull requests", async () => {
  const response = JSON.parse(
    answer({
      numbers: [
        queue([removed]),
        null,
        queue([removed], { number: 47 }),
        queue([removed], { number: 49 }),
      ],
      branches: [[node({ number: 49 })]],
    }),
  );
  response.errors = [
    { path: ["repository", "n1"], message: "Could not resolve pull request" },
    {
      path: ["repository", "b0", "nodes", 0, "commits"],
      message: "Unavailable",
    },
    {
      path: ["repository", "n2", "removals", "nodes", 0, "reason"],
      message: "Unavailable",
    },
  ];
  const gh = fakeGh(() => ({
    ...failed("gh: Unavailable"),
    stdout: JSON.stringify(response),
  }));
  const result = read(
    await readRepo(gh, {
      ...REPO,
      numbers: [42, 44, 47, 49],
      branches: ["retry-upload"],
      queueFrom: new Map([
        [42, { since: 0 }],
        [47, { since: 0 }],
        [49, { since: 0 }],
      ]),
    }),
  );
  expect(
    result.pulls.get("github.com/orbit/api#42")?.queue?.removals,
  ).toHaveLength(1);
  expect(result.pulls.get("github.com/orbit/api#47")?.queue).toBeUndefined();
  expect(result.pulls.get("github.com/orbit/api#49")?.queue).toBeUndefined();
  expect(gh.calls).toHaveLength(1);
});

it("asks from before the watch's first second because GitHub excludes the since timestamp", () => {
  const since = Date.parse("2026-12-27T21:31:22.789Z");
  const { fields } = queryOf({
    ...REPO,
    numbers: [42],
    branches: [],
    queueFrom: new Map([[42, { since }]]),
  });
  expect(fieldsOf(fields).get("q0")).toBe("2026-12-27T21:31:21.000Z");
});
