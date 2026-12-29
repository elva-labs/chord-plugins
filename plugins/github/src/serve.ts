/**
 * The plugin's wiring: the Pull requests section, its actions, the page
 * of reviews asked, the palette's overview command and what the app tells
 * it, joined to the watch and the offers, over the streams it is given.
 */

import { plugin, type RunOptions } from "@elva-labs/workbench-plugin";
import {
  askRows,
  confirmed,
  detailOf,
  GUIDE,
  GUIDE_URL,
  headerOf,
  heardOf,
  instructionsOf,
  keyOfReviewRow,
  keyOfRow,
  markOf,
  MERGE,
  OPEN,
  REFRESH,
  reviewRows,
  rowsOf,
  SECTION,
  sessionOf,
  STARTED,
  STARTED_TITLE,
  startedRowsOf,
  TITLE,
  UNWATCH,
  VIEW,
  WATCH,
} from "./app.js";
import { gh } from "./gh.js";
import { Chosen } from "./chosen.js";
import { Offers } from "./offers.js";
import { page } from "./page.js";
import { Pauses } from "./pauses.js";
import { remotes } from "./place.js";
import { Reviews } from "./reviews.js";
import { clock } from "./schedule.js";
import { Store } from "./store.js";
import { Watch } from "./watch.js";
import { repoOf } from "./wording.js";

/** What the agent is told of the watch tool. */
const WATCH_TOOL = {
  // Watching, or ending a watch, reads GitHub and keeps the watch in the
  // plugin's own store: it changes nothing in the repository or on GitHub.
  readOnly: true,
  description:
    "Watches a pull request for this session. The conversation is told when its checks finish, a review or comment comes, it conflicts with its base, it leaves the merge queue, or it is merged or closed, and the watch ends with the merge or the close. Each notice says what changed and the gh command that reads the rest. pr is the pull request's number, owner/repo#number, host/owner/repo#number or address; without a host it means the session's checkout's, and without pr the session's only open pull request is watched. instructions, what the prompter asked to be done when told, are repeated with each notice. stop: true ends the watch.",
  inputSchema: {
    type: "object",
    properties: {
      pr: {
        type: ["string", "number"],
        description:
          "The pull request: its number, owner/repo#number, host/owner/repo#number or address. A short form is on the host of the session's pull requests in that repository, else its checkout's, else the only one gh is signed in to, else github.com.",
      },
      instructions: {
        type: "string",
        description:
          "What to do when told, as the prompter asked, repeated with each notice. 2 KiB at most.",
      },
      stop: {
        type: "boolean",
        description: "Ends the watch instead of starting one.",
      },
    },
    additionalProperties: false,
  },
};

/** What the watch tool answers once a watch starts. */
export function watchingText(
  ref: { number: number; host: string; owner: string; name: string },
  instructions: string | null,
): string {
  const tag = `#${ref.number}`;
  return [
    `Watching ${tag} in ${repoOf(ref)}.`,
    "This conversation is told when checks finish, a review or comment comes, it conflicts with its base, it leaves the merge queue, or it is merged or closed.",
    ...(instructions === null
      ? []
      : ["The instructions are repeated with each notice."]),
    `It ends when ${tag} is merged or closed.`,
  ].join(" ");
}

/** Runs the plugin until the app stops it or the input ends. */
export async function serve(options: RunOptions = {}): Promise<void> {
  const p = plugin({ name: "github", version: "0.2.0", view: "wide" });
  const pauses = new Pauses();

  const watch = new Watch({
    gh,
    remotes,
    store: new Store(),
    clock,
    pauses,
    out: {
      fold: (project, session) => {
        void p.refresh(SECTION, project, session);
        void p.refresh(STARTED, project, session);
        offers.changed();
      },
      mark: (project, session, sign) => p.mark(project, session, markOf(sign)),
      notify: (project, session, text) => p.notify(project, text, session),
      tell: (session, text) => p.tell(session, text),
    },
  });

  const offers = new Offers({
    gh,
    remotes,
    clock,
    pauses,
    reviews: new Reviews(),
    chosen: new Chosen(),
    owned: (session) => watch.viewOf(session).lines.map((line) => line.pull),
    out: {
      notify: (project, text, target) => p.notify(project, text, null, target),
      fold: (project, session) => void p.refresh(SECTION, project, session),
      data: (project, data) => p.viewData(project, data),
      start: (project, answers, session) => p.start(project, answers, session),
      send: (answers, session, text) => p.send(answers, session, text),
      openUrl: (project, answers, url) => p.openUrl(project, answers, url),
      offer: (project) => void p.refreshPalette(project),
    },
  });

  const opened = (project: string): void => {
    p.view(project, { html: page() });
    void offers.opened(project);
  };

  p.section(SECTION, {
    title: TITLE,
    actions: ({ session }) => headerOf(watch.viewOf(session)),
    detail: ({ session }) => {
      const view = watch.viewOf(session);
      const detail = detailOf(view);
      if (detail !== null || session === null) return detail;
      return offers.reviewedBy(session).length > 0 ? "reviewing" : null;
    },
    rows: ({ project, session }) => [
      ...rowsOf(watch.viewOf(session)),
      ...(session === null
        ? []
        : [
            ...reviewRows(offers.reviewedBy(session)),
            ...askRows(offers.asksFor(project, session)),
          ]),
    ],
  });

  // The pull requests of the sessions a session started, a group inside
  // the fold. Its rows take the same actions as the fold's own.
  p.section(STARTED, {
    title: STARTED_TITLE,
    rows: ({ session }) => startedRowsOf(watch.viewOf(session)),
  });

  for (const section of [SECTION, STARTED]) {
    p.action(section, OPEN, ({ row, session, openUrl }) => {
      const review = keyOfReviewRow(row?.id);
      if (review !== null) {
        const url = offers.askOf(review)?.url;
        if (url !== undefined) openUrl(url);
        return;
      }
      openUrl(watch.urlOf(session, keyOfRow(row?.id)));
    });

    p.action(section, MERGE, async ({ row, session, input }) => {
      if (!confirmed(input)) return;
      await watch.merge(session, keyOfRow(row?.id));
    });

    // A watch on a started session's pull request is the session's whose
    // fold it is.
    p.action(section, WATCH, async ({ row, session, project, input }) => {
      if (session === null) {
        throw new Error("a watch is for a session: use the session's fold");
      }
      const key = keyOfRow(row?.id);
      const line = watch.shown(session).find((one) => one.pull.key === key);
      if (line === undefined) {
        throw new Error("that pull request is no longer shown");
      }
      await watch.watchPull(
        session,
        project,
        line.pull,
        instructionsOf(input),
        "user",
      );
    });

    p.action(section, UNWATCH, ({ row, session }) => {
      watch.unwatch(session, keyOfRow(row?.id));
    });
  }

  p.tool("watch", WATCH_TOOL, async (args, { project, session }) => {
    if (session === null) {
      throw new Error(
        "This call names no session, and a watch tells the session that started it. Call it from the session's own conversation.",
      );
    }
    if (
      args.pr !== undefined &&
      typeof args.pr !== "string" &&
      typeof args.pr !== "number"
    ) {
      throw new Error(
        "pr is the pull request's number, owner/repo#number, host/owner/repo#number or address.",
      );
    }
    if (args.stop === true) {
      const ref = watch.unwatchPull(session, args.pr);
      return `Stopped watching #${ref.number} in ${repoOf(ref)}. Nothing more is told of it.`;
    }
    const given =
      typeof args.instructions === "string" && args.instructions.trim() !== ""
        ? args.instructions.trim()
        : null;
    const ref = await watch.watchPull(
      session,
      project,
      args.pr,
      given,
      "agent",
    );
    return watchingText(ref, given);
  });

  p.action(SECTION, GUIDE, ({ openUrl }) => openUrl(GUIDE_URL));

  p.action(SECTION, REFRESH, async () => {
    await Promise.all([watch.refresh(), offers.refresh()]);
  });

  // The app hands data only to a page on screen, so the page is opened
  // before what it shows is sent.
  p.action(SECTION, VIEW, ({ project }) => {
    p.view(project, { html: page(), open: true });
    offers.show(project);
  });

  p.palette(
    "overview",
    {
      label: "Pull request overview",
      when: ({ project }) => offers.offered(project),
    },
    ({ project }) => {
      p.view(project, { html: page(), open: true });
      offers.show(project);
    },
  );

  p.on("hello", (event) => {
    for (const project of event.projects) opened(project);
    watch.ready();
  });

  p.on("project", (event) => {
    if (event.event === "opened") opened(event.path);
    else offers.closed(event.path);
  });

  p.on("session", (event) => {
    const told = sessionOf(event);
    if (told === null) return;
    if (told.ended) {
      watch.ended(told.session.id, told.session);
      offers.ended(told.session.id);
    } else {
      watch.told(told.session);
      offers.told(told.session.id, told.session.project, told.ref);
    }
  });

  p.on("command", (event) => watch.heard(heardOf(event)));

  p.on("view_message", (event) => {
    offers.message(event.project, event.payload, event.id ?? null);
  });

  p.on("sent", (event) => offers.sent(event.answers, event.outcome));

  p.on("told", (event) =>
    watch.outcome(event.id, event.session, event.outcome),
  );

  p.on("stop", () => {
    watch.stop();
    offers.stop();
  });

  await Promise.all([watch.start(), offers.start()]);
  await p.run(options);
  await Promise.all([watch.written(), offers.written()]);
}
