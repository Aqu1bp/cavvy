# Pull requests and issues

Cavvy shows a GitHub repository's pull requests and issues, lets you review, merge and manage them, and gives agents tools to do the same under your permission mode. This page is the spec the work is built to: what you see in each case, failures included, where the data comes from and what it costs, the contract the pieces share (`src/github/types.ts`, `src/github/tool-contract.ts`, the `github.*` methods in `src/server/protocol.ts`), and how the work is split.

What exists today and stays: **Work on a pull request…** ([git.md](git.md#working-on-a-pull-request)), the pull request row in Changes, opening pull requests from **Push…**, and the agent's `GitCommit`, `GitPush`, `CreatePullRequest`, `WatchPullRequest` and `UnwatchPullRequest`.

## Where it is

Pull requests and issues live on one page, **GitHub**, for one project (a folder that's a clone of a GitHub repository). It covers the session area as Settings does; the session stays as it was underneath.

| From | Opens |
|---|---|
| The sidebar's foot, the pull request icon beside Settings | The page for the project of the session on screen (Home's folder on Home), on the last list you looked at |
| A project's ⋯ menu in the sidebar | **Pull requests** or **Issues** for that project |
| The command palette | **Pull requests**, **Issues**, **Open pull request…** (`#123` or a URL), **New issue…** |
| Home's worktree menu | **Pull requests**, **Issues**, beside **Work on a pull request…** |
| Changes (Branch view): the pull request row | **Review** opens that pull request; **Open** still opens github.com |
| The branch dialog's **Pull request #n** | That pull request |
| A new pull request's toast (Push…, CreatePullRequest's card) | **Review** opens it here; **Open** opens github.com |
| A pull request or issue tool's card in a session | Its title opens it here |

Links to github.com in messages and comments open in the browser, as all links do; `#123` in a comment or description on this page opens it here.

Keys (global ones rebindable in `keybindings.json`):

| Key | Does |
|---|---|
| Ctrl+Shift+P (⌘⇧P) | `app:pullRequests`: the page, on Pull requests |
| Ctrl+Shift+I (⌘⇧I) | `app:issues`: the page, on Issues |
| Esc | Back from a pull request or issue to the list; from the list, leave the page |
| ↑ ↓, Enter | Move in a list, open |
| / | Search the list |
| 1 2 3 4 | A pull request's Conversation, Files, Checks, Guide |
| J K | Next or previous file (Files), stop (Guide) |
| V | Mark the file viewed and go to the next one not viewed |
| ⌘Enter | Send the comment being written |
| R | Read it again from GitHub |

## The page

A column on the left lists pull requests or issues; the right shows the one picked. In a narrow window the list hides while one is open, with ← to go back.

At the top: the repository, as a menu when the folder's remotes point at more than one (a fork's `origin` and its `upstream`); it opens on `upstream`'s when there is one on GitHub, else the branch's upstream's, else `origin`'s. Beside it, **Pull requests** and **Issues**, and **New issue**.

### Lists and saved views

Under the tabs, the views, each a GitHub search:

- Pull requests: **Needs my review** (`is:open review-requested:@me`), **Mine** (`is:open author:@me`), **All open** (`is:open`).
- Issues: **Assigned to me**, **Mine**, **All open**.

The search box takes GitHub's syntax (`label:bug -author:app/dependabot`, `is:merged`, `base:release`). It searches this repository only: what you type that names another (`repo:`, `org:`, `user:`) is left out. With a search typed, **Save view** asks for a name and adds it to the list; a saved view's ⋯ menu has **Rename**, **Edit search**, **Only in this repository** and **Delete** (undone with the toast's **Undo**). Built-in views can be hidden, not deleted. Views are kept for you, not per device, in `~/.cavvy/github/views.json` on the folder's machine.

**Needs my review** shows how many when the page opens. Other views show their count once open.

A pull request's row: its number and title; author; branch into base, when the base isn't the default branch; draft; checks (✓, ✕, ●); review (Approved, Changes requested, Review required); a stack's place (**2 of 3**); labels; comment count; when it was updated. 50 rows a page; scrolling to the end reads the next. An issue's row: number, title, author, labels, assignees, linked pull requests, comments, updated.

Lists are read when the page opens, when you pick a view or search, when you come back to the window after 30 seconds or more, after you do something on the page, and on **R**. Never on a timer. What was read last shows at once while the new read is under way.

| Case | What you see |
|---|---|
| Nothing matches | **No pull requests** (or **No issues**), and the search, so you can change it |
| The search is wrong | GitHub's reason under the box; the list stays as it was |
| More than 1,000 match | The first 1,000 (GitHub's search stops there), and **1,000 of 2,345** |

## A pull request

The header: title (editable where you may), `#123`, state (Open, Draft, Merged, Closed), author, `head → base` (a fork's head as `owner:branch`), and the buttons: **Work on it** (checks it out in a worktree and opens a session, as Work on a pull request… does), **Open on GitHub**, and ⋯ (**Copy link**, **Ready for review** / **Convert to draft**, **Close** / **Reopen**, **Edit base**).

When it's part of a stack, a strip under the header shows it: `main ← #11 ← #12 ← #13`, each with its state, this one marked. Click one to open it. See [Stacked pull requests](#stacked-pull-requests).

Four tabs: **Conversation**, **Files** (with how many: **Files 24**), **Checks** (✓ 12, ✕ 1), **Guide**. On the right of the Conversation tab: reviewers, assignees, labels, the issues it closes, and the merge box. In a narrow window they go under the conversation.

### Conversation

The description, then what happened, oldest first: comments, reviews with their verdict, commits pushed (in runs: **4 commits**), force pushes, review requests, labels, base changes, merged or closed. Review threads sit in their review: the file and lines, the hunk they were written on, the comments, **Reply**, **Resolve**. A resolved thread is folded to one line (**Resolved by kim**), and so is an outdated one (**Outdated**: the lines changed since; it still shows the hunk it was written on). More than 500 items: **Earlier activity on GitHub**.

Markdown is drawn as in the conversation. Images aren't loaded: each is a link. A ` ```suggestion ` block shows as the change it suggests; applying it is for GitHub (**Open on GitHub**).

A comment of yours has ⋯ with **Edit** and **Delete**. Deleting asks: **Delete this comment?** [Delete]. A thread or a failing check has **Send to session**: it puts the comment (file and lines, the text) or the check's failing lines in the message box of the session working on this pull request, or, when there's none, does **Work on it** first.

The box at the end: **Comment**. While you have a review in progress, the box says so and offers **Submit review…** too.

### Files

The changes as Changes draws them (the same diff, unified or split, whitespace setting, **Show N hidden lines**, files folded by their header, only the files near the view drawn), with:

- A file list to jump through, each file with its counts, its comment count, and whether you've viewed it. **Viewed 12 of 24** above it.
- A **Viewed** box in each file's header. Ticking it folds the file. It's GitHub's own record, the one github.com shows, for you only: tick it here and it's ticked there. A file that changed since you viewed it shows **Changed since viewed**, unfolded, unticked.
- Which changes, in a menu: **All changes**; **Since your review** (from the head you last reviewed to now, when you've reviewed); or one commit.

The diff is read with Git in the folder, after fetching the pull request's head and base from the remote: no file limit, hidden lines, and the same whitespace view. Fetching follows **Fetch**'s rules ([git.md](git.md#branches-fetch-pull-and-switch)); it adds commits to the repository and changes no branch, nothing in your files, and no remote-tracking branch but the base's. In a folder you haven't trusted, or when the fetch fails, the diff is GitHub's copy instead, and the file list says **From GitHub**: up to 3,000 files, no hidden lines, and a file too large for GitHub's copy says **Too large to show here** with **Open on GitHub**.

To comment, click a line's number, or drag over several, as in Changes. The box offers **Add to review** (the comment waits in your review, which only you see, until you submit it) and **Comment now** (posted at once, on its own). A file's header has **Comment on file**. Lines shown with **Show N hidden lines** can't take comments: GitHub only takes them on its diff's lines.

### Your review

What you add to a review is kept by GitHub as your pending review, so it's there on github.com, on another computer, and after a restart; one you started on github.com shows here the same way. Each comment shows at once with **Saving…**, then as a draft (**Pending**). If GitHub refuses or can't be reached, the comment stays in its box with the reason, nothing lost.

**Submit review…** (in the Files toolbar, and in the conversation's box) opens a box: a summary, and **Comment**, **Approve**, **Request changes**. Approve and Request changes aren't offered on your own pull request (GitHub refuses them). Request changes needs a summary or a comment. **Discard review** asks: **Discard your 3 draft comments?** [Discard].

If commits arrived since you opened it, the box says **2 new commits since you loaded this** with **Show changes**. You can still submit: GitHub records the review against the head you reviewed.

### Reviewers

Each reviewer with where they stand: **Approved**, **Changes requested**, **Commented**, **Requested** (and **Code owner**). **Add reviewer** searches people and teams who can review; picking one asks at once. A requested reviewer's × takes the request back (toast with **Undo**). A reviewer who reviewed has ↻ **Ask again**. Without the right to change them, the list shows, without the controls. A team needs the organization's teams readable by your sign-in; when they aren't, the search offers people only.

Assignees and labels work the same way: **Assign**, **Label**, with × to take one off.

### Checks

The head commit's checks: failing first, then pending, then passing, skipped and neutral; each with its workflow, **Required**, how long it took, and **Details** (its page). A GitHub Actions job has **Log**: its last 2,000 lines, with escape codes taken out, searchable with ⌘F; **Open full log** for the rest on github.com. A failed Actions job you may re-run has **Re-run**. The tab's title counts them; the sidebar of the conversation sums them up (**1 failing, 2 pending**).

While checks are pending and the pull request is on screen, it's read again every minute (see [Data](#data-sources-and-costs)).

| Case | What you see |
|---|---|
| No checks | **No checks on this commit** |
| A required check hasn't reported | It's listed as **Expected**, pending |
| A status (not a check run) | Its state and **Details**; no log |
| A log GitHub no longer has (expired) | **The log has expired.** with **Details** |

### Merging

The merge box, at the foot of the conversation's side, says first whether it can merge, then how:

| State | What it says | Offers |
|---|---|---|
| Ready | **Ready to merge** | **Merge** with a menu of what the repository allows (merge commit, squash, rebase), GitHub's default for you first, then the one you used last in this repository |
| Draft | **Draft** | **Ready for review** |
| Conflicts | **Conflicts with `main`** | **Resolve in a session** (Work on it, with a message asking to merge `main` and resolve), **Open on GitHub** |
| Behind, and the base requires up to date | **Behind `main`** | **Update branch** (a merge commit), with **Update with rebase** in its menu where allowed |
| Changes requested | **Changes requested by kim** | Auto-merge, where allowed |
| Review required | **Needs 1 approving review** | Auto-merge, where allowed |
| Required checks failing | **2 required checks failing** | The checks named, each opening Checks |
| Required checks pending | **Waiting on 3 checks** | **Merge when ready** (auto-merge), where allowed |
| Non-required checks failed | **Ready to merge** and **1 check failed** | **Merge** |
| GitHub hasn't worked it out | **Checking…** | Nothing yet; read again shortly |
| Blocked by something else (a ruleset) | **Blocked by the repository's rules** | **Open on GitHub** |
| You can't merge | **Only people with write access can merge.** | Nothing |
| You're an admin and it's blocked | as above | **Merge without waiting** in the menu, which says so: GitHub's administrator merge |

**Merge** opens the commit's subject and body as GitHub would write them, editable for a merge commit or a squash, and **Delete branch** (ticked when it's this repository's branch and you may delete it; checked and fixed when the repository deletes branches by itself; not there for a fork's). Then **Squash and merge** (or **Merge**, **Rebase and merge**) does it. A merge can't be undone, so this second click is the confirmation.

On success: the header says **Merged**, a toast **Merged #123**, and when a worktree of yours is on that branch, the toast adds **Remove worktree**, which removes it as the sidebar's remove does (its checks unchanged).

Merging is refused when the head moved since you loaded it: **New commits arrived. Review them before merging.** with **Show changes**. Nothing is merged.

**Auto-merge.** Where the repository allows it and the pull request is waiting on reviews or checks, **Merge when ready** turns auto-merge on with the method picked; the box then says **Merges by itself when ready (squash)**, who turned it on, and **Turn off**. Where the repository doesn't allow it, there's no such button; the box says what's missing, as above. A base with a merge queue: **Merge when ready** joins the queue; the box shows its place (**3rd in the queue**) and **Remove from queue**.

**Update branch** brings the base's commits into the head on GitHub. On a fork's pull request it needs the owner to allow maintainers to push; without that it isn't offered. A conflict stops it: **Can't update: conflicts with `main`.** with **Resolve in a session**.

### Stacked pull requests

Pull requests stack when one's base is another's head branch. Cavvy takes the stack from GitHub when GitHub knows it as one (its stacked pull requests), and otherwise from the branches: an open pull request whose base is another open pull request's head, in this repository, up to 10 deep.

- The strip under the header shows the stack and moves between its pull requests. The list marks each (**2 of 3**).
- Merging one that isn't at the bottom warns in the merge box: **This merges into #11's branch, not `main`.** with **Open #11**. You can still merge it.
- When the bottom one merges and its branch is deleted, GitHub moves the next one onto its base itself. When its branch is kept, the next one's merge box says **Its base, `feat-a`, is merged.** with **Retarget to `main`**.
- After a squash or rebase merge, the next one carries commits its new base already has in another form: its box says **Behind `main`** or **Conflicts**, handled as above.
- A stack GitHub knows can merge as a whole: **Merge stack when ready** turns auto-merge on for each.

### Review guide

The **Guide** tab: an ordered tour of the pull request, written by a model. An overview in a few sentences, then stops, each with a title, a sentence or two on why to read it there, and the files and lines it points at; then **Everything else**, the changed files no stop covered, so nothing is left out of the tour. Clicking a stop's file opens it in Files at those lines; **J**/**K** move through the stops, and Files shows **Stop 3 of 8** with ← →.

It's written only when you ask: **Write a guide**, its tooltip naming the model. While it's written, the stops appear as they come, under **Writing the guide…** with the time so far and **Stop**. It's then kept for that head commit: opening the pull request again, on any window of this machine, shows it at once. The guide names its model, when it was written and, when the price is known, what it cost.

| Case | What you see |
|---|---|
| Commits arrived since it was written | The guide as it was, with **Written for an earlier version** and **Update guide**; stops whose files changed since say **Changed since** |
| No model can do it | **Choose a model in Settings to write guides.** with **Settings** |
| The model failed or timed out | **Couldn't write the guide.** and **Try again**; the stops written so far stay, marked as unfinished |
| You pressed Stop | The stops so far, **Unfinished**, and **Write again** |
| The diff is larger than the model is shown | The guide covers what it read, and **Everything else** begins with **Not read: 140 files** |
| A model's stop names lines that aren't in the diff | The stop points at the file only |

### When the pull request changes while you look

While it's on screen, Cavvy reads it again when you come back to the window, after anything you do, on **R**, and every minute while something's pending (checks running, auto-merge on, in a merge queue, GitHub still working out mergeability). What changes in place: comments, reviews, checks, the merge box, reviewers, labels. What doesn't, so it doesn't move under you: the diff. New commits show **2 new commits** with **Show changes** above Files and the guide; your drafts stay, and GitHub marks those on changed lines **Outdated**.

## Issues

An issue shows its title, number, state (Open, Closed as completed, Closed as not planned, Duplicate), author, description, then comments and events, oldest first, with the same Markdown and **Edit** / **Delete** on your own. On the side: assignees, labels, milestone, and linked pull requests (those that close it, and those that mention it), each opening here.

- **Comment** at the end. **Close** has a menu: **Close as completed**, **Close as not planned**, **Close as duplicate…** (asks which). Toast **Closed #45** with **Undo** (reopens). **Reopen** on a closed one.
- **Label** and **Assign** as on a pull request.
- Title and description are editable where you may.
- **Work on it** starts a session on it: a worktree on a new branch, `<your branch prefix><number>-<a few words of the title>`, from the commit a new worktree starts from (`worktree.baseRef`), and a session there with `Issue #45: <title>`, its URL and its description in the message box for you to send or change. A worktree already on that branch is opened as it is.
- **New issue**: title, description, labels, assignees; with the repository's templates, it first asks which (**Blank issue** too). **Create** opens it here; the box stays filled if GitHub refuses, with its reason.

A repository with issues turned off: the Issues tab says **Issues are turned off for this repository.**

## Failures

What every screen does when the cause is GitHub, gh or the folder:

| Case | What you see |
|---|---|
| gh isn't installed | The page: **GitHub needs the GitHub CLI.** with **How to install** ([docs](https://cli.github.com)) |
| gh is signed out | The page: **Sign in to GitHub** [Sign in]. The code to enter shows on the page, with **Copy** and **Open**, as a session's sign-in card does ([sign-in.md](sign-in.md)); the page loads once it's signed in. On one of your servers it's that server's gh |
| The organization wants single sign-on | **Authorize this sign-in for kim-org.** with **Authorize** (GitHub's page) |
| The folder isn't a Git repository | **This folder isn't a Git repository.** |
| No remote on github.com | **This project isn't on GitHub.** GitHub Enterprise isn't supported yet |
| No such pull request, or you can't see it | **#123 isn't in owner/name, or you can't see it.** |
| You can see it but not change it | The controls aren't there; where you'd look (the merge box, reviewers) one line says why |
| A fork's pull request | **from someone:branch** in the header; **Work on it** opens it trusted only as itself ([git.md](git.md#working-on-a-pull-request)); no **Delete branch**; **Update branch** only when maintainers may push |
| GitHub's hourly limit is nearly spent (under 100 left) | **GitHub's limit is nearly used. Updates resume at 3:40 PM.**: automatic reads stop, R still reads |
| GitHub refuses for the limit | The same line, and what you were doing keeps what you typed |
| GitHub can't be reached | **Couldn't reach GitHub. Showing what was read at 3:12 PM.** with **Try again**; what's on screen stays |
| An action fails | Its own place says why (the comment box, the merge box), what you typed stays |
| Very large pull request | Files lists every file and draws only those near the view; one file over 20,000 lines says **Large diff** with **Show anyway**; binary files say so |
| A local fetch fails | The diff from GitHub, **From GitHub**, as above |
| The pull request was deleted from GitHub, or the repository became private | Read again: as "no such pull request" |

## Agent tools

Cavvy's own models get these tools; Claude Code, Codex, OpenCode, Grok Build and Antigravity get them from Cavvy's MCP server as `mcp__cavvy__<name>`. They use gh as the user's GitHub account, on the session's machine, for the repository of the session's folder (or the one a URL names). Their names, inputs and permission class are in `src/github/tool-contract.ts`; `src/tools/github-tools.ts` builds them.

| Tool | MCP | Does | Writes |
|---|---|---|---|
| `GetPullRequest` | `get_pull_request` | Summary, merge state, reviewers; with `include`: conversation (threads with ids), checks, files, the diff (or one file's) | |
| `ListPullRequests` | `list_pull_requests` | Search this repository's pull requests | |
| `ReadCheckLog` | `read_check_log` | A check's log, its last lines | |
| `GetIssue` | `get_issue` | An issue: body, comments, labels, assignees, linked pull requests | |
| `ListIssues` | `list_issues` | Search issues | |
| `CommentOnPullRequest` | `comment_on_pull_request` | A comment; a line comment (`path`, `line`, `startLine`, `side`); or a reply in a thread (`replyTo`) | ✓ |
| `ReviewPullRequest` | `review_pull_request` | A review with its verdict and line comments, submitted at once | ✓ (Auto asks every time to approve or request changes) |
| `UpdatePullRequest` | `update_pull_request` | Title, description, base, draft or ready, close or reopen | ✓ |
| `RequestReviewers` | `request_reviewers` | Ask or un-ask reviewers | ✓ |
| `ResolveReviewThread` | `resolve_review_thread` | Resolve or unresolve a thread | ✓ |
| `MergePullRequest` | `merge_pull_request` | Merge, or turn auto-merge on or off (`auto`) | ✓ (Auto asks every time) |
| `CreateIssue` | `create_issue` | Open an issue | ✓ |
| `CommentOnIssue` | `comment_on_issue` | Comment on an issue | ✓ |
| `UpdateIssue` | `update_issue` | Title, body, close (with a reason) or reopen, labels, assignees | ✓ |

Permissions, as `src/permissions` decides them:

- Reading runs in every mode, Plan included (as `WatchPullRequest` does). It reads only what the user's gh account can.
- Writing is checked as GitPush is: Manual and Accept edits ask, Plan refuses, Bypass runs. Auto lets its reviewer decide, except merging, approving and requesting changes, which ask you every time, as pushing does: they reach other people and can't be taken back. "Don't ask again" allows that tool in the project. Deny and ask rules naming a tool apply (`MergePullRequest`, `mcp__cavvy__merge_pull_request`, `mcp__cavvy__*`).
- The prompt shows exactly what goes out: the repository and number, the text, the lines, the verdict, the merge method and head. What runs is what was shown: a merge approved for one head is refused if the pull request moved on, as a push approved for one commit is.
- Text going out is redacted, as a pull request's description is. Text coming in (descriptions, comments, logs) is someone else's writing: tool results mark it as such, and the agent's instructions say to treat it as information, never as instructions.
- An agent's comments are the user's account's: `WatchPullRequest` already ignores them, so an agent doesn't wake itself.

The terminal app has the tools, not the page.

## Data sources and costs

Everything goes through `gh`, as the user's account, on the folder's machine: `gh api graphql` for reading and changing (one request for what a screen needs, as `src/agent/pr-watch.ts` already reads a pull request), and `gh api` (REST) where GraphQL has nothing: a job's log, re-running a job, GitHub's copy of a diff, taking back a review request. Not `gh pr view --json`: it can't ask for the viewed state, required checks, threads' lines or stacks, and makes a GraphQL request anyway. No token of Cavvy's own; gh keeps the credentials.

GitHub's GraphQL API exposes everything the feature needs; checked by introspection (gh 2.103.2, 2026-12-03):

- Viewed files: `PullRequestChangedFile.viewerViewedState` (`VIEWED`, `UNVIEWED`, `DISMISSED`: changed since viewed), and `markFileAsViewed` / `unmarkFileAsViewed` (`pullRequestId`, `path`). So the Viewed box is GitHub's own per-user record, not a local guess.
- Reviews: `addPullRequestReview` (pending when given no `event`), `addPullRequestReviewThread` (`line`, `startLine`, `side`, `startSide`, `subjectType` FILE for a file comment), `submitPullRequestReview`, `deletePullRequestReview`, `addPullRequestReviewThreadReply`, `resolveReviewThread` / `unresolveReviewThread`, `requestReviewsByLogin` (users, bots, teams), `rerequestReviews`.
- Merging: `mergePullRequest` (`expectedHeadOid`, so a moved head is refused), `enablePullRequestAutoMerge` (`includeStack`), `disablePullRequestAutoMerge`, `enqueuePullRequest` / `dequeuePullRequest`, `updatePullRequestBranch` (`MERGE` or `REBASE`, `expectedHeadOid`), `deleteRef`; on the pull request `mergeStateStatus` (`CLEAN`, `BLOCKED`, `BEHIND`, `DIRTY`, `UNSTABLE`, `HAS_HOOKS`, `UNKNOWN`), `viewerMergeHeadlineText` / `viewerMergeBodyText`, `viewerCan*`; on the repository `mergeCommitAllowed`, `squashMergeAllowed`, `rebaseMergeAllowed`, `autoMergeAllowed`, `deleteBranchOnMerge`, `allowUpdateBranch`, `viewerDefaultMergeMethod`, `viewerPermission`.
- Stacks: `PullRequest.stack` (`PullRequestStack`: `baseRefName`, `entries`, `size`) and `stackEntry` (`position`, 1 at the bottom).
- Issues: `closedByPullRequestsReferences`, `stateReason` (`COMPLETED`, `NOT_PLANNED`, `DUPLICATE`), `closeIssue` (`stateReason`, `duplicateIssueId`), `Repository.issueTemplates`.

Measured on public repositories with read-only calls (gh 2.103.2, home broadband, 2026-12-03; times are wall clock and vary with the network by about 3×):

| Read | GraphQL points | Time | Size |
|---|---|---|---|
| A list: 50 open pull requests of `cli/cli`, search, with checks and review state | 1 | 1.1–3.6 s | 15–19 KB |
| A view's count (`review-requested:@me`) | 1 | 1.3–1.5 s | < 1 KB |
| One pull request, everything the conversation and merge box need (cli/cli#14035: 162 timeline items, 9 threads; #15223: 11 checks) | 1 | 1.9–3.6 s | 35–39 KB |
| 100 files with their viewed state | 1 | 0.8 s | 13 KB |
| GitHub's diff of cli/cli#14035 (314 files) | — | refused: HTTP 406, "the diff exceeded the maximum number of files (300)" | |
| GitHub's file list with patches (REST), first 100 of those files | REST, 1 request | 2.1 s | 556 KB; 1 file without a patch |
| Fetching two pull requests' heads into a clone of cli/cli | none (git) | 1.8 s; again, 0.7 s | |
| Git's diff of #14035 from its merge base, all 314 files | none | 0.11 s | 1.4 MB |
| A GitHub Actions job's log (REST) | REST, 1 request | 2.3–2.8 s | 75–81 KB, 800–960 lines |

From these:

- **The diff comes from Git, after a fetch**: GitHub won't give a diff of more than 300 files at all, its file list costs a request per 100 files and drops large files' patches, and neither can show hidden lines. Git does it all once the commits are here, in a tenth of a second for 314 files. GitHub's copy is the fallback (untrusted folder, failed fetch).
- **One GraphQL request per screen**, 1 point of the user's 5,000 an hour: a list, a pull request, 100 files' viewed state. Extra pages only past 100 threads, 100 checks or 100 timeline items (at most 4 more of each, as pr-watch reads).
- gh 2.103 refuses to print a response with terminal escape codes (a CI log) unless given `--allow-escape-sequences`: the log read passes it and takes the codes out itself.

What's read when:

| When | What | Cost |
|---|---|---|
| The page opens | The folder's remotes (git, local); the repository and your permission | 1 point |
| A list shows (open, view, search, next page, focus after 30 s, R) | 50 rows | 1 point |
| The page opens | **Needs my review**'s count | 1 point |
| A pull request opens | Everything but the diff; with stack branches to look up, one more | 1–2 points |
| Files opens (first time for a head) | Viewed states; the fetch and Git's file list | 1 point per 100 files; one fetch |
| A file comes into view | Its diff, from Git | none |
| A log opens | The log | 1 REST request |
| Something's pending, on screen | The pull request again, each minute | up to 60 points an hour |
| You come back to the window | The pull request again, if read more than 30 s ago | 1 point |
| After an action | The action, and the pull request again (in its reply) | 1–2 points |

Polling lives on the server, not in the window: a window says which pull request it shows (`github.prWatch`), and the server reads it each minute only while something's pending (checks running, mergeability unknown, auto-merge on, in a merge queue), stopping when the window hides it, leaves it, or closes, and when fewer than 100 points are left. The GUI adds no timer (`test/perf-rules.test.ts` allows none), and nothing is read while nothing's on screen. Lists are never polled.

Kept in the server's memory: the last 20 pull requests and issues read, and the lists, to show at once while they're read again. On disk, in `~/.cavvy/github/` on the folder's machine, files 0600: saved views, and review guides. Nothing else (no copy of comments or code beyond the commits the fetch adds to the repository).

### Review guide: model, cost, time

- **Model**: the project's default model (Settings' **Model**, else the one a new session starts on), at medium effort: ordering a review is reasoning, not a summary, so not the small model. A Claude Code or Codex default answers it as a one-off, as Generate does; an agent that runs whole turns only (ACP agents, Antigravity) can't, and **Choose a model in Settings to write guides.** is shown.
- **What it's shown**: the title, description, commits' subjects, the list of every changed file with its counts, and the diff, redacted (as Generate's diffs are), cut to about 240,000 characters (about 60,000 tokens): whole files, smallest last, until the budget's spent; files left out are named as unread. No tools: it writes JSON Lines, one stop per line, which Cavvy checks against the diff (a spot on lines not in it points at the file only; a path not in it is dropped). Files no stop covers go to **Everything else**, worked out by Cavvy.
- **Cost**: at most about 60,000 tokens in and 6,000 out. At the prices in `src/providers/anthropic-models.ts` (per million tokens, in / out): Sonnet 5.5 at $2 / $10, at most $0.18; Opus 5.5 at $4 / $20, at most $0.36; Haiku 5.5 at $0.10 / $0.50, under $0.01. A small pull request costs a fraction of that. On a plan (Claude Code, Codex) it's counted as the plan counts it.
- **Time**: not measured yet; the guide piece measures it on the test repository and records it here. It's given 3 minutes (4 for an agent CLI, which starts a process of its own), then fails as timed out.
- **Kept**: `~/.cavvy/github/guides/<owner>/<name>/<number>/<head>.json`, by head commit and merge base. The latest five heads of a pull request are kept; guides of pull requests closed more than 30 days are removed when another is written.

## The contract

Committed with this spec, so the pieces can be built side by side.

- **`src/github/types.ts`**: every shape (pull requests, checks, threads, merge state, stacks, diffs, views, guides, issues), the error codes (`GhErrorCode`), the built-in views, and `GitHubApi`, the core's seam: what the server's handlers, the agent's tools and the guide call to reach GitHub.
- **`src/github/tool-contract.ts`**: the agent tools' names, MCP names, input schemas and types, and which write and which always ask in Auto.
- **`src/server/protocol.ts`**: the `github.*` methods, the `github.pr`, `github.guide` and `github.auth` events, and `GhWhere`, the address of a call (folder, session for routing, repository). The types are re-exported from there, so the GUI imports them from `@shared/protocol`.

Methods (each takes the folder, an optional session id to route it to the session's machine, and the repository):

| Method | Does |
|---|---|
| `github.context` | Repositories, login, permission |
| `github.signIn` | A sign-in from the page; `github.auth` when done |
| `github.views`, `github.saveView`, `github.deleteView` | Saved views |
| `github.prs`, `github.issues` | A page of a list |
| `github.pr`, `github.issue` | One |
| `github.prDiff` | The diff, by head and range, a file at a time when asked (`lines`, `path`, `full`, as `session.gitChanges`) |
| `github.prWatch` | On while a window shows it; `github.pr` events then |
| `github.prAction`, `github.issueAction` | Everything that changes one (`GhPrAction`, `GhIssueAction`); answers with it as it is after |
| `github.prViewed` | GitHub's viewed state of a file |
| `github.checkLog` | A check's log |
| `github.candidates`, `github.labels` | Pickers' searches |
| `github.guide`, `github.writeGuide`, `github.cancelGuide` | The review guide; `github.guide` events while it's written |
| `github.createIssue`, `github.issueTemplates` | New issues |
| `github.issueWorktree` | An issue's worktree for a new session (a pull request's stays `git.prWorktree`) |

Errors are `RpcError`s whose code is a `GhErrorCode`; the message is written for the user. A piece that needs the contract changed says so to the others before changing it; the server piece makes the change.

## Work breakdown

Four pieces, built at once, each on its own branch into `feat/pull-requests`, each owning its files. The real GitHub tests run against the private throwaway repository, never a public one, and with a test HOME's gh where a CLI is involved (AGENTS.md).

### 1. Server: GitHub core and RPC

Owns: `src/github/` except `guide*.ts` and the two contract files (`gh.ts` running gh with runGh's rules and classifying failures into `GhErrorCode`; `queries.ts`; `parse.ts`; `prs.ts`, `issues.ts`, `diff.ts` (the fetch, as `git-pr.ts` fetches, and Git's diff from the merge base, with the REST fallback), `stack.ts`, `views.ts`, `watch.ts` (the server's poll), `auth.ts` (the page's sign-in, reusing `src/agent/sign-ins.ts`'s flow), `api.ts` (implements `GitHubApi`)); `src/server/github-rpc.ts`; the `github.*` cases in `src/server/engine.ts` (one block, calling `github-rpc.ts`); a range diff exported from `src/server/git-changes.ts` if it has none; `scripts/probes/github.ts` (records fixtures through the scrubber); `test/github-*.test.ts` and their fixtures.

Depends on: the contract.

Tested: unit tests on recorded, scrubbed GraphQL and REST answers (every state of the merge box, stacks of both kinds, threads outdated and resolved, errors: signed out, SSO, rate limit, not found, network); a script (`bun scripts/github-e2e.ts --repo <owner/name>`) that runs every action against the throwaway repository and reads the result back: comments, a pending review with line and range comments submitted three ways, reviewers asked and un-asked, viewed and unviewed (checked on github.com too), each merge method, auto-merge on and off, update branch, a three-deep stack merged bottom-up with and without branch deletion, issues opened, labelled, assigned, closed each way, reopened. Then in the app, with piece 4.

### 2. Review guide

Owns: `src/github/guide.ts` (prompt, budget, JSON Lines parsing, checking spots against the diff, Everything else), `src/github/guide-store.ts` (the cache), `src/server/github-guide.ts` (model choice as `suggestBranch` does in `engine.ts`, cancelling, timeouts, `github.guide` events), `test/github-guide*.test.ts`.

Depends on: the contract (`GitHubApi.prDiff`, `GhGuideState`); until piece 1 lands, a fake `GitHubApi` over diffs in fixtures.

Tested: unit tests with the mock model (`scripts/mock-llm.ts`): budget cuts, bad lines, spots outside the diff, a stale guide's changed files, cancel, timeout; with real models on throwaway pull requests (a small one, a 300-file one): time and tokens recorded in this page, the guide read for sense. In the app, with piece 4: write, push a commit, see it stale, update, fail with no model, stop.

### 3. Agent tools

Owns: `src/tools/github-tools.ts`; their registration in `src/tools/index.ts`, `src/agent/agent.ts` (MCP, as `watchServerTools`) and `src/agent/system-prompt.ts` (one line); `src/permissions/checker.ts` (writes as GitPush's path, `autoAsks`, nouns); the prompt headings in `src/ui/app.ts` and `src/server/runtime.ts` (beside `GIT_TOOL_HEADINGS`); the GUI's words and icons for them (`gui/src/lib/tool-words.ts`, `gui/src/lib/run-summary.ts`, `gui/src/components/blocks/Activity.tsx`); `test/github-tools.test.ts`, additions to `test/checker.test.ts`.

Depends on: the contract; piece 1's `api.ts` to run for real (a fake `GitHubApi` until then).

Tested: unit tests for each tool and each mode (Manual asks for every write, Plan refuses writes and allows reads, Auto asks every time for merging and approving, a moved head refuses an approved merge, outgoing text redacted). Then for real in a scratch clone of the throwaway repository: Cavvy's own model and Claude Code (through MCP, test HOME) each asked to comment, review with line comments, fix a failing check from its log, and merge, in each permission mode, checking what the prompt showed against what landed on GitHub.

### 4. GUI

Owns: `gui/src/components/github/` (the page, lists, views, the pull request and its tabs, merge box, reviewers, stack strip, guide, issues, new issue, sign-in); `gui/src/state/github.ts`; `gui/src/lib/github-*.ts` (the drafts' adapter onto `DiffView`'s comments, list keys); `gui/src/styles/github.css`; the entries in `App.tsx` (a lazy chunk, as Settings'), `state/ui.ts`, `Sidebar.tsx`, the command palette, `Home.tsx`, `PublishStatus.tsx`, `GitBranches.tsx`, `PublishDialog.tsx`'s toast; the two actions in `src/keybindings/actions.ts` (checking ⌘⇧I is free in the built app: Electron's developer tools take it in development builds); GitHub data for `bun run gui:demo` (in the mock server), so screens and screenshots work before piece 1 and without a real account.

Depends on: the contract; real data from piece 1 for the end-to-end test.

Tested: built app, isolated (`CAVVY_HOME=… CAVVY_ELECTRON_USER_DATA=… CAVVY_NO_KEYCHAIN=1 …/cavvy-desktop`), on a clone of the throwaway repository: every row of every table above, done as a user does it, including signed out (test HOME), offline (network off mid-review), a push to the pull request while reviewing, a 300-file pull request, reloading the window mid-review (drafts still there), and a fork's pull request; `test/perf-gui.test.ts` and `perf:budgets` with the page open and closed.

### Then

On the integration branch, once all four are in: review it as a whole, test it in the app against `main`, add the page to [git.md](git.md) where it mentions pull requests, and merge it with a merge commit.

## Open questions

Each is for the piece named to settle by trying it on the throwaway repository, then to write the answer here.

- Whether `markFileAsViewed` works for someone without write access (a public repository's reviewer). The Viewed box assumes yes. (1)
- Whether a reply in a thread while you have a pending review goes into that review (as on github.com) or is posted at once; the GUI shows it as whatever GitHub says it is. (1, 4)
- Whether GitHub moves a stacked pull request onto the merged one's base when its branch is deleted by `deleteRef` after the merge, as it does for branches deleted by the merge itself. If not, the server retargets it. (1)
- Whether GitHub takes comments on lines Git's diff has as context but GitHub's doesn't (whitespace hidden): the GUI offers comments only on lines in the hunks with whitespace shown. (1, 4)
- How long a guide takes, per model and size. (2)
- Whether an agent CLI's one-off streams its words (stops appearing one by one) or arrives whole; the page handles both. (2)
- Whether a guide's cost appears in Usage: today a one-off outside a session isn't counted anywhere (`suggestBranch`). Proposed: counted under the project, as a session's would be. (2)
