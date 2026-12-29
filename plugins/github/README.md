# github

The pull requests a session made, and those of the sessions it started,
on GitHub or GitHub Enterprise, with their checks and reviews: one fold
under the session, a mark on its row,
and a line on that row when something about them changes. A pull request
can be watched for a session, which then is told in its conversation what
changed. It reads everything through `gh`, signed in as you are.

## The fold

**Pull requests** has a row per pull request the session owns: its number
and title, then the branch and a few words on how it stands. The
repository's name leads the line when the rows span more than one. A row's state is the
worst of its checks and its reviews: failed for a failing check or changes
requested, busy while checks run, waiting on a review, ok when all is well.
Its facts say the same at length: which checks failed and how many passed,
who requested changes, approved or was asked to review, whether it merges
without conflicts or is behind its base, whether it is a draft, and, once
it is done, that it was merged or closed.

**From sessions it started**, a group inside the fold, holds the pull
requests of the sessions this one started, and of the sessions they
started in turn, at any depth. They are ordered by the session that made
them, each session's followed by those of the sessions it started, open
ones first, then by number. Each row's second line starts with the name
of the session that made it, and its first fact says who that is: "Made
by Author: jitter, which this session started", or "started by" the
session that started it when that is not this one, and "which has ended"
once it has. A session without a name, or an app that does not send
names, is named by its worktree's branch. A session that is closed and
one that is put away both read as ended, and their pull requests stay
listed as long as their claims do. A session that started none has no
group, and the fold of a session that was started is as it would be
without a starter.

Enter opens the pull request on GitHub. Merge is on the row when GitHub
says it can go in as it is and you may merge it; it asks first, naming the
base and the repository's own way of merging, and merges with that, only
if the head is still the commit you saw. The header reads everything again
with Refresh.

When nothing is owned and no session it started has any, there is no
fold. The line beside the title is
empty unless something stands in the way of the session's pull requests;
then it says what and how to fix it, and the header says Try again: `gh`
not on the PATH, a host `gh` is not signed in to, with the `gh auth login
--hostname` line to run, a rate limit on a host and the time of day it
lifts, a repository GitHub cannot find, or, in a few words, what `gh` said
when a call failed.

## What it needs

`gh` on the PATH the plugin runs with, signed in. The plugin checks when it
is turned on and when the app starts, with one `gh auth status`, and again
on Check again. When `gh` is there and signed in nothing is said. When it
is not, the project's own Pull requests fold says so, beside its title and
in its rows, until a check finds it:

- **GitHub CLI, not found**: the install command for the machine
  (`brew install gh` on macOS, `winget install --id GitHub.cli` on Windows,
  a pointer to the guide elsewhere), an Install guide action that opens
  cli.github.com, and a row for the sign-in that waits on it.
- **Signed in to GitHub, not signed in**: run `gh auth login`.

The fold is the project's, so a session's own Pull requests fold takes its
place once there is one. Nothing is shown as a fault of the app, and the
rest of the plugin works as before: its reads still say what stands in the
way on the session's fold. A check that gets no answer from `gh` within ten
seconds, or an answer it does not know, says nothing.

## Whose pull requests

A pull request is a session's when the session ran `gh pr create`, it
succeeded, and it printed the address. When the output is held back,
because the command shared a line with others that print, the plugin asks
`gh pr view` in the command's folder for the branch it pushed, and claims
what it finds only when that was made in the last ten minutes and no other
session has it. A `gh pr create` that failed, or that found the pull
request already there, claims nothing. `gh pr merge`, `gh pr close` and
`gh pr ready` never claim; they only make the plugin read again.

A session in a worktree the app made for it also owns the pull request
whose head is its branch, unless another session claimed it. A folder alone
is never enough, so sessions sharing a checkout do not see each other's.

A pull request is one session's own. The session that started it, and
the one that started that one, show it in their group as above, from the
`startedBy` the app tells, kept on disk so it outlasts the session that
was started. A started session whose worktree's branch found a pull
request claims it once it is read, so it stays with its starter after
the session ends. A running session in a pull request's own worktree
takes it from a session that has ended, so one that goes on from its
notes under a new id keeps its pull requests. When a starter goes on that
way, the sessions it started follow it to the new id, those it stopped
included: the plugin moves them when the app says, with `continues` on
the new session's line, which session it goes on from, and when a session
it started is told again with the new id as its starter in place of one
that no longer runs.

## Watching a pull request

A watch tells its session, in the conversation, when the pull request
needs it: its checks fail or all pass, someone reviews it or comments, it
starts to conflict with its base, leaves the merge queue, or is merged or
closed. The session
reads the rest with `gh` and does what it was asked to; the plugin only
tells. Falling behind the base is not told.

- **The agent** starts one with the `watch` tool (`github_watch`), giving
  `pr` as a number, `owner/repo#number`, `host/owner/repo#number` or an
  address, or nothing for the session's only open pull request, else the
  only open one of the sessions it started, and the
  `instructions` the prompter gave. `stop: true` ends it. A call without a session is refused, and
  so is a pull request GitHub does not have, with what `gh` said. The tool
  says it only reads, starting and stopping alike, as it changes nothing
  on GitHub or in the checkout, so Chord runs it without asking in plan
  mode and in a session that reads only.
- **You** start one with Watch on the pull request's row, which asks for
  instructions, or none. A watched row says watching, opens to since when
  and the instructions kept, and offers Stop watching instead. Watch on a
  row from a session it started watches it for the session whose fold it
  is, and the pull request stays the other session's.

`host/owner/repo#number` and the address name the host outright. Without
one, `owner/repo#number` is on the host of a pull request the session has
in that repository, else the host of the session's checkout, else the only
host `gh` is signed in to, else github.com. Only that host is asked, and the
refusal names it. A number is looked for among the session's own pull
requests first, then among those of the sessions it started, and refused
as ambiguous only when it matches more than one of the same kind. A
number the session has no pull request for is in the
repository of its checkout, the base one in a fork. Stopping a watch goes by
what is watched.

Each notice names the pull request by number and repository and nothing
written on GitHub: people by their login, never the name on their
profile, and failed checks in quotes, each on one line of plain
characters. Then comes the `gh` command that reads the rest, with
`--repo`, then the instructions kept with the watch, so they survive a
compacted or resumed conversation:

```
#42 in acme/orbit-api: a check failed on the latest push, "test" (1 of 3).
Read it with gh pr checks 42 --repo acme/orbit-api.
Instructions given with this watch: Fix failing checks.
```

When checks pass, the notice says if the pull request is in the merge
queue or auto-merge is on, and that it has not merged yet. The queue
runs its own checks. If GitHub removes the pull request, the watch gives
the reason, queue run and failed checks when available. It names failed
jobs even if the rest of the run was cancelled.

```
#42 in acme/orbit-api: GitHub removed it from the merge queue (failed_checks). It is not in main. Queue run 12345 failed on "test".
Read it with gh run view 12345 --repo acme/orbit-api --log-failed.
```

The watch says when someone removed it manually, when a run was
cancelled and when the pull request is back in the queue. Each removal
since the watch started counts once, even across sleep or a restart.
A merge or close takes the place of any removals still waiting to be told.

Each change is told once, never your own reviews or comments, and the
bots' comments and reviews are counted together. A watch on a pull request that
already needs action, a failed check, changes requested or a conflict,
tells that at once; otherwise starting one says nothing. What happens
while the session cannot take a line, or while the app is closed, is kept
and told in one notice once it can be. A line told just before the
plugin or the app quit, whose delivery the plugin never heard, is told
again after the restart. A session put away is resumed with the notice. A session is told one line at least ten seconds apart and
twelve an hour at most, and a line the app does not put to the session
goes on its row instead. The watch ends when the pull request is merged
or closed, told once without the instructions, when you stop it, when the
app says its session will not come back, or when its session has not been
seen for a month.

A watched open pull request is read once a minute, and every 30 seconds
for ten minutes after its head moved, whether its session runs or not.
The same repository query reads up to five removal events per watched
pull request at a time and the first 100 checks on each queue commit.
On GitHub.com the query cost one GraphQL rate limit point with or without
the queue fields for 1, 3, 5 and 10 pull requests by number. If a host
lacks those fields, the plugin retries without them and leaves them out
on that host until restart.

## The mark

A session that watches a pull request has no mark, whatever state its pull
requests are in and after a watch ends, since the session is the one told
and the one acting. A pull request the session owns and does not watch,
with a failing check or changes requested, is the user's to see, so the
mark is then the pull-request icon in failed. The row in the fold keeps its
full state, colours and words, including that a pull request is watched.

On a session with no watch, the pull-request icon on the session's row, with how many of its pull
requests are open, and of those of the sessions it started, tinted by the
worst of their states. Hovering says how many, how many of them came from
sessions it started, as in "3 open pull requests, 2 from sessions it
started: a failing check", and why: a failing check, changes requested,
waiting on review, checks running, or all well. It goes when none is
open.

## The lines on the row

A line on the session's row, for the pull requests the session owns, when
a check fails, when the checks pass after failing, when someone approves,
requests changes or comments in a review, and when one is merged or closed.
Each change is told once, and nothing is told about a pull request the
first time it is seen. Your own reviews are not told. Only the session that
owns the pull request is told while it runs. Once it has ended, the
nearest running session up the chain of those that started it is told
instead, and nobody when none runs.
A pull request the session watches is told in its conversation instead.
There are no settings, so every kind is on.

## Reviews asked of you

The open pull requests whose authors asked you by name for a review, on
every host an open project's repository is on, at most 30 a host. A team
asked on your behalf does not count. A review asked since the last look is
told once as the plugin's own notification, one by itself and several in
one line; clicking it opens the page at that pull request. The asks the
plugin finds when it starts are not told.

A session's fold has a row, "N reviews asked of you", whose View opens the
page, while the session's project is a repository on a host searched. It
counts the reviews asked in the repositories of the session's chips, as
the page below shows them, and every review asked when it has none. A
review session has a row for the pull request it reviews, and the line
beside the title says reviewing.

The page lists each review asked: its title, repository, author and age,
its checks, and where it stands. An ask's age is the pull request's, from
when it was opened, since GitHub does not say when the review was asked;
the page sorts by it too. While a start or a line for a pull request waits
on the app's answer, at most half a minute, another click on it does
nothing.

- **Review requested.** Start review asks, on the app's card, to start a
  Reviewer session named `Review #42 in orbit/api` in a worktree of the
  project the pull request's repository is open as: the page's own project
  when it is that repository, otherwise the first project that is. It is
  told to check the pull request out with `gh pr checkout --repo`, read the
  change, run the tests that apply, and post nothing to GitHub. When the
  pull request comes from a fork, it is told to read the change and run
  nothing from it, its tests included.
- **Reviewing**, while that session runs. Go to session brings it on
  screen.
- **Review ready to read**, once it ended or was put away. Read review
  brings it on screen.
- **Re-review requested**, when you reviewed and were asked again.
  Re-review sends the session that reviewed a line to look again. When
  that session will not come back, the app's card offers a new one
  instead. When the session cannot take the line, such as a terminal busy
  with a command, the row says so and Re-review can be clicked again.
- **Not a project here**, when no open project has the repository. Open
  on GitHub is all there is.

A prompt names the pull request only by repository, number and address,
never by its title, author or anything else someone wrote, and tells the
session to take the pull request's text as its author's words. Every `gh`
command in it names the repository, so the checkout's remotes never pick
another one. The page
draws titles and names as text. Clicking a title opens the pull request
on GitHub.

The page follows the app's theme. Which session reviewed which pull
request is kept in `reviews.json` beside the claims, for a month or 200
pull requests.

## Pull request overview

**Pull request overview** in the app's command palette opens the page for
the project, as View on a fold's row does: your open pull requests, then
the reviews asked of you. Each of yours has its title, repository, branch,
checks, reviewers and a few words on how it stands, and opens on GitHub.
The reviews asked are those the search above found. The command is offered
where the project's repository is on a host `gh` is signed in to, which an
expired token still counts as. Signing in to a GitHub Enterprise host
brings the command only after a read, and nothing reads on a timer while
no open project is on a host that is searched, so use Refresh then.

A row of repository chips beside the title keeps the page to those
repositories. They are the chips of the session on screen, and start as
the project's repository, while its host is one searched, and every
repository the session opened a pull request in. A chip's cross takes it
away, and the "+" opens a picker of the repositories with a pull request
on the page, the chosen ones first, where typing narrows the list and a
click or Enter ticks or unticks one; the list keeps its order while it is
open, and Escape or a click away closes it. With no chips the page shows
every repository. What a session chose is kept for it, across a session
put away and a restart of the plugin or the app, and a pull request it
opens later adds no chip once it has chosen. While none of the project's
sessions is on screen, the page has the project's own chips, starting as
its repository. A notification for a pull request the chips leave out
shows its repository as one more chip on the page, which is not kept and
goes when another session comes on screen. A problem on a host shows on
the page only while a chip is on that host, or while there are no chips.

## When it reads

Once a minute while any pull request it shows is open, half as long again
each time nothing changed, up to five minutes, and not at all when none is.
A watched pull request keeps the reads to a minute at most, as above.
At once after one of the commands above, on Refresh, and when a session
starts. Every repository is one GraphQL call per read, however many pull
requests it holds. A host that is rate limited, or has fewer than a hundred
calls left, is left alone until GitHub says its limit lifts, at most half
an hour, while the other hosts go on being read. The folds with pull
requests on that host say so while it waits.

The reviews asked of you are searched on a timer of their own, one GraphQL
call per searched host: once a minute, half as long again each time
nothing changed, up to five minutes, and not at all while no open project
is a repository on github.com or a host `gh` is signed in to. At once when a project
opens and on the page's Refresh. A rate limit is the host's, so a host
paused for one waits for both, and Refresh or Try again on the page lifts
the pause for both.

Your own pull requests are searched with the reviews asked once a
project's page has been opened, until the project closes: the newest 30 on
each searched host, one more GraphQL call a host, and the newest 30 in
each repository that is a chip of such a page, one call a repository.

## Hosts

Whatever `gh` is signed in to. A pull request's host is the one in its
address, and a branch's is the one in the checkout's remote, given to `gh`
as `--hostname` or `GH_HOST`. A branch is only looked up on a host `gh auth
status` lists, so a remote on a host you never signed in to costs nothing.
What `gh auth status` said holds for ten minutes, so signing in to a host
is noticed within that while something is being read, or at once on
Refresh.

A folder that is not a git checkout has no host. When `git` fails or takes
more than ten seconds in one that may be, the sessions in that worktree and
the page say why, a short form given to `watch` there is refused, and the
remotes are read again later. While a worktree's remote is
on a host `gh` is not signed in to, it is asked again every ten minutes, at
most three times, and then not until Refresh.

A repository that fails to read shows the failure only on the sessions with
pull requests in it. GitHub gives the same answer for a repository that was
deleted and one the account `gh` uses cannot see, so one it cannot find
keeps its claims: the sessions with pull requests in it say so, and it is
not read again until Try again, Refresh or a restart, or until a session
makes a pull request in it. Its claims go with the session, as all do.

## What it runs

`gh` and `git config --get-regexp ^remote\.` in a session's folder, and
nothing else (the check for `gh` runs where the plugin runs), each as an argument list rather than a line for a shell. A
call that has not answered within a minute is ended. Its one tool for the
agent is `watch`.

## Not covered

- A remote through an SSH alias of your own, such as `git@work:orbit/api`,
  names a host GitHub does not know, so a worktree session on it gets no
  pull request by its branch. Claims from `gh pr create` work as usual. A
  short form given to `watch` there needs its host.
- Only the first 100 checks of a pull request are read. When there are
  more, GitHub's overall state for all of them stands in for the rest, as
  one more check that failed or is running, so a failure past the first 100
  still shows, without its name.

## Where the claims are

`~/.agent-workbench/plugins/github/sessions.json`, the pull requests each
session owns, keyed by the agent's session id, so they outlast the plugin
and the app. A pull request merged or closed three days ago goes, so does a
session not seen for a month, and past 200 sessions or 50 pull requests a
session the oldest go first. Which session started which is kept beside
the claims, with each started session's name and branch, until it has not
been seen for a month, and at most 1000. The chips chosen are in `chips.json` beside
it, by session id and by project, until a month after a choice was last
made or its session last seen, and at most 200 of each. The watches are in
`watches.json` beside it, by session id, with their instructions and what
is still to tell, until their session has not been seen for a month.
`WORKBENCH_GITHUB_HOME` puts that directory under a home of its own, which
is what the tests use.
