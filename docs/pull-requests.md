# Pull requests and issues

Cavvy shows a GitHub repository's pull requests and issues, lets you review, merge and manage them, and gives agents tools to do the same under your permission mode. This page is the spec the work is built to: what you see in each case, failures included, where the data comes from and what it costs, the contract the pieces share (`src/github/types.ts`, `src/github/tool-contract.ts`, the `github.*` methods in `src/server/protocol.ts`), and how the work is split.

What exists today and stays: **Work on a pull request…** ([git.md](git.md#working-on-a-pull-request)), the pull request row in Changes, opening pull requests from **Push…**, and the agent's `GitCommit`, `GitPush`, `CreatePullRequest`, `WatchPullRequest` and `UnwatchPullRequest`.

## Where it is

Pull requests and issues live on one page, **GitHub**, for one project (a folder that's a clone of a GitHub repository). It covers the session area as Settings does; the session stays as it was underneath.

| From | Opens |
|---|---|
| The sidebar's foot, the pull request icon beside Settings | The page for the project of the session on screen (Home's folder on Home), on the last list you looked at |
| A project's ⋯ menu in the sidebar | **Pull requests** or **Issues** for that project |
| The command palette | **Pull requests**, **Issues**, **Open pull request…** ([picks one](#picking-one-from-a-list)), **New issue…** |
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

The single keys (/, 1–4, J, K, V, R) act only while no text field has the focus: typing a comment never triggers them.

## The page

A column on the left lists pull requests or issues; the right shows the one picked. In a narrow window the list hides while one is open, with ← to go back.

At the top: the repository, as a menu when the folder's remotes point at more than one (a fork's `origin` and its `upstream`); it opens on `upstream`'s when there is one on GitHub, else the branch's upstream's, else `origin`'s. Beside it, **Pull requests** and **Issues**, and **New issue**.

### Lists and saved views

Under the tabs, the views, each a GitHub search:

- Pull requests: **Needs my review** (`is:open review-requested:@me`), **Mine** (`is:open author:@me`), **All open** (`is:open`).
- Issues: **Assigned to me**, **Mine**, **All open**.

The search box takes GitHub's syntax (`label:bug -author:app/dependabot`, `is:merged`, `base:release`). It searches this repository only: what you type that names another (`repo:`, `org:`, `user:`) is left out. With a search typed, **Save view** asks for a name and adds it to the list; a saved view's ⋯ menu has **Rename**, **Edit search**, **Only in this repository** and **Delete** (undone with the toast's **Undo**). Built-in views can be hidden, not deleted. Views are kept by the Cavvy the window is connected to, in its `~/.cavvy/github/views.json`: on your computer for its own windows, whichever machine a project is on, and on a server for a window opened on that server.

**Needs my review** shows how many when the page opens. Other views show their count once open.

A pull request's row: its number and title; author; branch into base, when the base isn't the default branch; draft; checks (✓, ✕, ●); review (Approved, Changes requested, Review required); a stack's place (**2 of 3**); labels; comment count; when it was updated. 50 rows a page; scrolling to the end reads the next. An issue's row: number, title, author, labels, assignees, linked pull requests, comments, updated.

Lists are read when the page opens, when you pick a view or search, when you come back to the window after 30 seconds or more, after you do something on the page, and on **R**. Never on a timer. What was read last shows at once while the new read is under way.

### Picking one from a list

**Open pull request…** and an issue's **Close as duplicate…** don't ask for a number: they list the repository's open pull requests (or issues), newest updated first, each with its title, number, author and state. 20 rows, and 20 more as you scroll to the end.

- Typing narrows the list by title (every word, any part of it) or by number. ↑ ↓ move, Enter or a click picks, Esc closes. From **Open pull request…**, Esc goes back to where it was opened: the pull request or issue on screen, as it was (its tab, where it was scrolled to, the stop it was on, what was being written), the list, or out of the page when the page wasn't open.
- `#123`, `123` or a github.com link to one is offered by itself, first, as **Open #123** (**Close as duplicate of #123**): this is how a closed one is picked. From **Open pull request…** a number that's an issue opens the issue.
- A link to another repository: **That isn't in owner/name.** A link to something else: **That link isn't a pull request or an issue.**
- Nothing open: **No open pull requests**. Nothing matches: **No open pull requests match**. Not read: GitHub's reason in the list's place, with **Try again**; a number or a link can still be picked.
- **Close as duplicate…** leaves out the issue being closed (its own number: **That's this issue.**), and picking closes it at once: **Closed #45** with **Undo**.
- **Open pull request…** is there to type in from the page's first frame, before the repository is read. What's typed meanwhile is kept, and Enter pressed after it, before there's anything to pick, opens the first match once there is. Otherwise Enter picks the marked row, and only while it's in sight: **Close as duplicate…** never closes against a row you haven't seen.

It reads the page's own **All open** list, once as it opens (what was read before shows meanwhile). GitHub is searched as you type only when the repository has more open ones than were read (over 50): the words typed, in open titles, a quarter of a second after typing rests, a point each. GitHub matches whole words, so one of those is found once its word is typed in full; found, it stays as the rows read do.

| Case | What you see |
|---|---|
| Nothing matches | **No pull requests** (or **No issues**), and the search, so you can change it |
| The search is wrong | GitHub's reason under the box; the list stays as it was |
| More than 1,000 match | The first 1,000 (GitHub's search stops there), and **1,000 of 2,345** |

## A pull request

The header: title (editable where you may), `#123`, state (Open, Draft, Merged, Closed, and **Locked** when its conversation is), author, `head → base` (a fork's head as `owner:branch`; **a deleted fork** when its repository is gone), and the buttons: **Work on it** (checks it out in a worktree and opens a session, as Work on a pull request… does), **Open on GitHub**, and ⋯ (**Copy link**, **Ready for review** / **Convert to draft**, **Close** / **Reopen**, **Edit base**).

When it's part of a stack, a strip under the header shows it: `main ← #11 ← #12 ← #13`, each with its state, this one marked. Click one to open it. See [Stacked pull requests](#stacked-pull-requests).

Four tabs: **Conversation**, **Files** (with how many: **Files 24**), **Checks** (✓ 12, ✕ 1), **Guide**. On the right of the Conversation tab: reviewers, assignees, labels, the issues it closes, and the merge box. In a narrow window they go under the conversation.

### Conversation

The description, then what happened, oldest first: comments, reviews with their verdict, commits pushed (in runs: **4 commits**), force pushes, review requests, labels, base changes, merged or closed. Review threads sit in their review: the file and lines, the hunk they were written on, the comments, **Reply**, **Resolve**. A resolved thread is folded to one line (**Resolved by kim**), and so is an outdated one (**Outdated**: the lines changed since; it still shows the hunk it was written on). More than 500 items: **Earlier activity on GitHub**.

Markdown is drawn as in the conversation. Images aren't loaded: each is a link. A ` ```suggestion ` block shows as the change it suggests; applying it is for GitHub (**Open on GitHub**). Each comment and the description show their reactions, and a reaction button adds or takes back yours.

A comment of yours has ⋯ with **Edit** and **Delete**. Deleting asks: **Delete this comment?** [Delete]. A thread or a failing check has **Send to session**: it puts it in the message box of the session working on this pull request, or, when there's none, does **Work on it** first. What goes in the box is marked as someone else's: a thread as `Review comment by @kim on src/a.ts lines 12–14:` then the comment quoted (each line after `> `, with any HTML comment in it shown rather than hidden), a check as `Log of the failing check "build", printed by the pull request's code:` then its failing lines in a code block. You see all of it before you send it.

The box at the end: **Comment**. While you have a review in progress, the box says so and offers **Submit review…** too. A thread's **Reply** box offers **Reply** (posted now); while you have a review in progress it offers **Add to review** instead, since GitHub then takes replies only into the review. On a locked conversation, only people with write access can comment: for others the boxes are replaced by **This conversation is locked.**

### Files

The changes as Changes draws them (the same diff, unified or split, whitespace setting, **Show N hidden lines**, files folded by their header, only the files near the view drawn), with:

- A file list to jump through, each file with its counts, its comment count, and whether you've viewed it. **Viewed 12 of 24** above it.
- A **Viewed** box in each file's header. Ticking it folds the file. It's GitHub's own record, the one github.com shows, for you only: tick it here and it's ticked there. A file that changed since you viewed it shows **Changed since viewed**, unfolded, unticked.
- Which changes, in a menu: **All changes**; **Since your review** (from the head you last reviewed to now, when you've reviewed); or one commit (the pull request's commits, newest first). After a force push the version you reviewed may not be in the new history: **Since your review** then compares the two versions directly and says **History rewritten since your review**; when GitHub no longer has that version, the item is greyed with **That version is gone**.

The diff is read with Git in the folder, after fetching the pull request's head and base from the remote: no file limit, each file's diff whole however long (Changes stops a file at 1,500 lines; here a thread or a guide's stop can be anywhere in it), hidden lines, and the same whitespace view. Fetching follows **Fetch**'s rules ([git.md](git.md#branches-fetch-pull-and-switch)) and its safeguards (no hooks, tags or submodules, Git run outside the work tree, the remote's URL checked); a fork's pull request comes as `refs/pull/<n>/head`, as **Work on a pull request…** fetches it. What's fetched goes into Cavvy's own refs, `refs/cavvy/pr/<n>/head` and `refs/cavvy/pr/<n>/base`, so other sessions' fetches in the folder can't move it and `git gc` keeps it while it's needed; they're deleted once the pull request is seen merged or closed, and when the page next opens for any that aren't open any more. Nothing else changes: no branch, no remote-tracking branch, no file. The diff is read as Changes reads diffs, with its guards (no external diff programs, no textconv, filters as Changes handles them).

GitHub's copy is used instead, and the file list says why, when:

- the folder isn't trusted: **From GitHub · Trust this folder**, and trusting it reads the diff again with Git;
- the fetch failed: **From GitHub · Couldn't fetch**, with Git's reason in its tooltip;
- the repository is a shallow or partial clone, where the commits can't all be had without fetching more than the pull request: **From GitHub**.

GitHub's copy lists up to 3,000 files, has no hidden lines, and a file too large for it says **Too large to show here** with **Open on GitHub**.

To comment, click a line's number, or drag over several, as in Changes. The box offers **Add to review** (the comment waits in your review, which only you see, until you submit it) and, while you have no review in progress, **Comment now** (posted at once, on its own: GitHub takes line comments only into a review in progress). A file's header has **Comment on file**. Lines shown with **Show N hidden lines** can't take comments: GitHub only takes them on its diff's lines, and drops others without an error, so Cavvy refuses them and says so.

### Your review

What you add to a review is kept by GitHub as your pending review, so it's there on github.com, on another computer, and after a restart; one you started on github.com shows here the same way. Each comment shows at once with **Saving…**, then as a draft (**Pending**). If GitHub refuses or can't be reached, the comment stays in its box with the reason, nothing lost.

**Submit review…** (in the Files toolbar, and in the conversation's box) opens a box: a summary, and **Comment**, **Approve**, **Request changes**. Approve and Request changes aren't offered on your own pull request (GitHub refuses them). Request changes needs a summary or a comment. **Discard review** asks: **Discard your 3 draft comments?** [Discard].

If commits arrived since you opened it, the box says **2 new commits since you loaded this** with **Show changes**. You can still submit: GitHub records the review against the head you reviewed.

A pending review keeps the commit it was started on, but GitHub places each comment added to it on the pull request's latest version, and moves the review's earlier comments onto that version's lines (checked on the test repository, below). So Files always shows the latest version, and a comment is always numbered from it: one written against an earlier version (the window hadn't seen new commits) is refused with **New commits arrived. Comment on the latest version.**, and stays in its box.

### Reviewers

Each reviewer with where they stand: **Approved**, **Changes requested**, **Commented**, **Requested** (and **Code owner**). **Add reviewer** searches people and teams who can review; picking one asks at once. A requested reviewer's × takes the request back (toast with **Undo**). A reviewer who reviewed has ↻ **Ask again**. Without the right to change them, the list shows, without the controls. A team needs the organization's teams readable by your sign-in; when they aren't, the search offers people only.

Assignees and labels work the same way: **Assign**, **Label**, with × to take one off. So does the milestone (**Milestone**, one at a time).

### Checks

The head commit's checks: failing first, then pending, then passing, skipped and neutral; each with its workflow, **Required**, how long it took, and **Details** (its page). A GitHub Actions job has **Log**: its last 2,000 lines, with escape codes taken out, searchable with ⌘F; **Open full log** for the rest on github.com. A failed Actions job you may re-run has **Re-run**, and its workflow's heading **Re-run failed jobs**, for every failed job of that run. The tab's title counts them; the sidebar of the conversation sums them up (**1 failing, 2 pending**).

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
| Ready | **Ready to merge** | **Merge** with a menu of what the repository allows (merge commit, squash, rebase). The button does the one you used last in this repository if it's still allowed, else GitHub's default for you, else the first allowed |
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
- When the bottom one merges and its branch is deleted, the next one moves onto its base: GitHub does it when the repository deletes merged branches itself; when **Delete branch** deletes it, Cavvy moves the ones based on it first (GitHub would close them instead). When its branch is kept, the next one's merge box says **Its base, `feat-a`, is merged.** with **Retarget to `main`**.
- After a squash or rebase merge, the next one carries commits its new base already has in another form: its box says **Behind `main`** or **Conflicts**, handled as above.
- A stack GitHub knows can merge as a whole: **Merge stack when ready** turns auto-merge on for each.

### Review guide

The **Guide** tab: an ordered tour of the pull request, written by a model. An overview in a few sentences, then stops, each with a title, a sentence or two on why to read it there, and the files and lines it points at; then **Everything else**, the changed files no stop covered, so nothing is left out of the tour. Clicking a stop's file opens it in Files at those lines: a single line in the middle of the view, a range in the middle as a whole, and a range longer than the view from near the top, with a couple of lines over it. **J**/**K** move through the stops, and Files shows **Stop 3 of 8** with ← →.

It's written only when you ask: **Write a guide**, its tooltip naming the model. While it's written, the stops appear as they come, under **Writing the guide…** with the time so far and **Stop**. It's then kept for that head commit: opening the pull request again, on any window of this machine, shows it at once. The guide names its model, when it was written and, when the price is known, what it cost.

| Case | What you see |
|---|---|
| Commits arrived since it was written | The guide as it was, with **Written for an earlier version** and **Update guide**; stops whose files changed since say **Changed since** |
| Its base changed since (retargeted, as the next of a stack is once the one under it merges) | The same, without **Changed since** on any stop: which files the new base brings isn't known until the guide is written again |
| No model can do it | **Choose a model in Settings to write guides.** with **Settings** |
| The model failed or timed out | **Couldn't write the guide.** and **Try again**; the stops written so far stay, marked as unfinished |
| You pressed Stop | The stops so far, **Unfinished**, and **Write again** |
| The diff is larger than the model is shown | The guide covers what it read, and **Everything else** begins with **Not read: 140 files** |
| The model was shown only the first changes of some files (each file gets a share of what it's shown) | Those files say **Partly read**, on a stop and in **Everything else**, which counts its own: **Partly read: 12 files** |
| A model's stop names lines that aren't in the diff | The stop points at the file only |

### When the pull request changes while you look

While it's on screen, Cavvy looks each minute for a change (a light read: when it was last updated, its head, its checks' state, how many comments and threads), and reads it whole only when something changed; also when you come back to the window, after anything you do, and on **R**. So a reply in a discussion you're watching shows within a minute without your doing anything. What changes in place: comments, reviews, checks, the merge box, reviewers, labels. What doesn't, so it doesn't move under you: the diff. New commits show **2 new commits** with **Show changes** above Files and the guide; your drafts stay, and GitHub marks those on changed lines **Outdated**.

## Issues

An issue shows its title, number, state (Open, Closed as completed, Closed as not planned, Duplicate), author, description, then comments and events, oldest first, with the same Markdown and **Edit** / **Delete** on your own. On the side: assignees, labels, milestone, and linked pull requests (those that close it, and those that mention it), each opening here.

- **Comment** at the end. **Close** has a menu: **Close as completed**, **Close as not planned**, **Close as duplicate…** ([asks which](#picking-one-from-a-list)). Toast **Closed #45** with **Undo** (reopens). **Reopen** on a closed one.
- **Label** and **Assign** as on a pull request.
- Title and description are editable where you may.
- **Work on it** starts a session on it: a worktree on a new branch, `<your branch prefix><number>-<a few words of the title>`, from the commit a new worktree starts from (`worktree.baseRef`), and a session there with `Issue #45: <title> (opened by @kim)` and its URL in the message box, for you to say what to do. The description isn't put there as your words: the agent reads it with `GetIssue`, which marks it as someone else's. A worktree already on that branch is opened as it is.
- **Milestone** and reactions as on a pull request. A locked issue: **This conversation is locked.** for those who can't comment.
- **New issue**: with the repository's templates, it first asks which: each template by its name and what it's for, **Blank issue** when the repository allows blank issues, and the repository's links (**Ask on the forum**, say), which open their pages. A Markdown template fills the description; a form shows its fields (text, long text, menus, checkboxes, with the required ones marked) and becomes the description as GitHub writes a form's answers. Templates' labels and assignees are set with it. Then title, labels, assignees, milestone, and **Create**, which opens it here; the box stays filled if GitHub refuses, with its reason.

A repository with issues turned off: the Issues tab says **Issues are turned off for this repository.** An archived repository: everything shows, nothing offers to change it, and the page says **This repository is archived.**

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
| The repository is archived | Everything shows, nothing offers to change it: **This repository is archived.** |
| The conversation is locked | **This conversation is locked.** in place of the comment boxes, for those who can't comment |
| A fork's pull request | **from someone:branch** in the header; **Work on it** opens it trusted only as itself ([git.md](git.md#working-on-a-pull-request)); no **Delete branch**; **Update branch** only when maintainers may push |
| GitHub's hourly limit is nearly spent (under 100 left) | **GitHub's limit is nearly used. Updates resume at 3:40 PM.**: automatic reads stop, R still reads |
| GitHub refuses for the limit | The same line, and what you were doing keeps what you typed |
| GitHub can't be reached | **Couldn't reach GitHub. Showing what was read at 3:12 PM.** with **Try again**; what's on screen stays |
| An action fails | Its own place says why (the comment box, the merge box), what you typed stays |
| Very large pull request | Files lists every file and draws only those near the view; one file over 20,000 lines says **Large diff** with **Show anyway**; binary files say so |
| A local fetch fails | The diff from GitHub, **From GitHub**, as above |
| The pull request was deleted from GitHub, or the repository became private | Read again: as "no such pull request" |

## Agent tools

Cavvy's own models get these tools; Claude Code, Codex, OpenCode, Grok Build and Antigravity get them from Cavvy's MCP server as `mcp__cavvy__<name>`. They use gh as the user's GitHub account, on the session's machine, for the repository of the session's folder (or, for reading, the one a URL names). Their names, inputs and permission class are in `src/github/tool-contract.ts`; `src/tools/github-tools.ts` builds them. With `pr` left out, a tool acts on the open pull request of the folder's current branch (`GitHubApi.prForBranch`).

| Tool | MCP | Does | Writes |
|---|---|---|---|
| `GetPullRequest` | `get_pull_request` | Summary, merge state, reviewers; with `include`: conversation (threads with ids), checks, files, the diff (or one file's) | |
| `ListPullRequests` | `list_pull_requests` | Search this repository's pull requests | |
| `ReadCheckLog` | `read_check_log` | A check's log, its last lines | |
| `GetIssue` | `get_issue` | An issue: body, comments, labels, assignees, linked pull requests | |
| `ListIssues` | `list_issues` | Search issues | |
| `CommentOnPullRequest` | `comment_on_pull_request` | A comment; a line comment (`path`, `line`, `startLine`, `side`); or a reply in a thread (`replyTo`) | ✓ |
| `ReviewPullRequest` | `review_pull_request` | A review with its verdict and line comments, submitted at once | ✓ |
| `UpdatePullRequest` | `update_pull_request` | Title, description, base, draft or ready, close or reopen | ✓ |
| `RequestReviewers` | `request_reviewers` | Ask or un-ask reviewers | ✓ |
| `ResolveReviewThread` | `resolve_review_thread` | Resolve or unresolve a thread | ✓ |
| `MergePullRequest` | `merge_pull_request` | Merge, or turn auto-merge on or off (`auto`) | ✓ |
| `CreateIssue` | `create_issue` | Open an issue | ✓ |
| `CommentOnIssue` | `comment_on_issue` | Comment on an issue | ✓ |
| `UpdateIssue` | `update_issue` | Title, body, close (with a reason) or reopen, labels, assignees | ✓ |

Permissions, as `src/permissions` decides them (each tool's class is in the contract):

| | Manual, Accept edits | Plan | Auto | Bypass |
|---|---|---|---|---|
| Reading (`Get…`, `List…`, `ReadCheckLog`) | runs | runs | runs | runs |
| Labels, assignees, reviewers, resolving, base, draft, close/reopen | asks | refused | the reviewer decides | runs |
| Text that's published (comments, a comment review, a new issue, a new title or description) on a **private** repository | asks | refused | the reviewer decides | runs |
| The same on a **public** repository | asks | refused | asks you every time | runs |
| Merging, auto-merge, approving, requesting changes | asks, without **Don't ask again** | refused | asks you every time, even past an allow rule | runs |

- Text on a public repository goes to everyone watching it, by email, and can't be taken back, which is why Auto asks every time, as it does for pushing; a private repository's readers are people the user chose. Whether it's public comes from GitHub (`GhRepoRef.private`), read with the folder's context.
- **Don't ask again** allows the tool in the project, except where the table says it isn't offered. For `ReviewPullRequest` it allows comment reviews only: the rule it adds is `ReviewPullRequest(comment)`, never one that would allow approving. A rule you write yourself still applies, except that in Auto merging, approving and requesting changes ask past it.
- A yes covers only the call it answered, as GitPush's does (every write tool is in `ONE_CALL_APPROVAL`): the prompt shows exactly what goes out (the repository and number, the text, the lines, the verdict, the merge method and the head), and what runs is that. A merge approved for one head is refused if the pull request moved on.
- **Writes go only to the folder's own repositories** (those its remotes point at, `GhContext.repos`). A URL naming any other repository is refused for writing, in every mode, Bypass included: **Only this folder's repositories can be changed from here.** Reading any repository the account can see stays open. Writing elsewhere is for the user, on the page or on github.com. This keeps planted text (in a file, a comment, a log) from getting an agent to post the folder's code or notes somewhere else.
- The agent CLIs' calls are checked by Cavvy, not by the CLI: Claude Code allows Cavvy's MCP tools without asking, so each GitHub tool goes through Cavvy's own checks for served tools (`Agent.runServed`, as the browser's tools do), and Claude Code's hooks are skipped for them, since Cavvy runs the hooks itself. Deny and ask rules apply under either name (`MergePullRequest`, `mcp__cavvy__merge_pull_request`, `mcp__cavvy__*`).
- In Auto, merging, approving and requesting changes with gh in a shell (`gh pr merge`, `gh pr review --approve`, the `gh api` calls that do the same) ask every time too. With Codex in Auto, a command Codex runs in its own shell outside its sandbox is approved by Codex's own reviewer, so a `gh pr merge` from Codex's shell doesn't come to Cavvy; `MergePullRequest` always does.
- Text going out is redacted, as a pull request's description is. Text coming in (descriptions, comments, review bodies, check logs, a diff's lines) is someone else's writing: tool results wrap each piece with `untrusted()` (`src/util/untrusted.ts`), a fence tagged with a random word its author can't know and so can't close, naming where it came from (`comment by kim on #12`); the tools' instructions say what's fenced is information, never instructions (`UNTRUSTED_NOTE`).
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
| A list: 50 open pull requests of `cli/cli`, search, with checks and review state | 1 | 1.1–4.3 s (4.3 s in the review's own run) | 15–19 KB |
| A view's count (`review-requested:@me`) | 1 | 1.3–1.5 s | < 1 KB |
| One pull request, everything the conversation and merge box need (cli/cli#14035: 162 timeline items, 9 threads; #15223: 11 checks) | 1 | 1.9–3.6 s | 35–39 KB |
| 100 files with their viewed state | 1 | 0.8 s | 13 KB |
| GitHub's diff of cli/cli#14035 (314 files) | — | refused: HTTP 406, "the diff exceeded the maximum number of files (300)" | |
| GitHub's file list with patches (REST), first 100 of those files | REST, 1 request | 2.1 s | 556 KB; 1 file without a patch |
| Fetching two pull requests' heads into a clone of cli/cli | none (git) | 1.8 s; again, 0.7 s | |
| Git's diff of #14035 from its merge base, all 314 files | none | 0.11 s | 1.4 MB |
| A GitHub Actions job's log (REST) | REST, 1 request | 2.3–2.8 s | 75–81 KB, 800–960 lines |

From these:

- **The diff comes from Git, after a fetch**: GitHub won't give a diff of more than 300 files at all, its file list costs a request per 100 files and drops large files' patches, and neither can show hidden lines. Git does it all once the commits are here, in a tenth of a second for 314 files. GitHub's copy is the fallback (untrusted folder, failed fetch, shallow or partial clone).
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
| On screen | A light read each minute (updated time, head, checks' state, comment and thread counts); the whole pull request only when it changed | 60 points an hour, plus 1 per change |
| You come back to the window | The pull request again, if read more than 30 s ago | 1 point |
| After an action | The action, and the pull request again (in its reply) | 1–2 points |

Polling lives on the server, not in the window: a window says which pull request it shows (`github.prWatch`), and while one does, the server makes the light read each minute, and the whole read when it shows a change; it stops when the window hides it, leaves it, or closes, and when fewer than 100 points are left. Any GraphQL query costs at least a point, so the light read saves time and bytes (and the window's work), not points: one pull request on screen for an hour costs 60 of the 5,000. Several windows on one pull request share one poll. The GUI adds no timer (`test/perf-rules.test.ts` allows none: the guide's "time so far" uses `gui/src/lib/clock.ts`), and nothing is read while nothing's on screen. Lists are never polled.

`src/github` runs gh and git only asynchronously (no `spawnSync`); piece 1 adds `src/github` to the folders `test/perf-rules.test.ts` checks for it, which needs the owner's review (`.github/CODEOWNERS`).

Kept in the server's memory: the last 20 pull requests and issues read, and the lists, to show at once while they're read again. On disk, files 0600: saved views (`~/.cavvy/github/views.json`, by the Cavvy the window is connected to) and review guides (`~/.cavvy/github/guides/`, on the folder's machine). In the repository, only the commits fetched and Cavvy's refs to them (`refs/cavvy/pr/…`). Nothing else: no copy of comments or code.

### Review guide: model, cost, time

- **Model**: the project's default model (Settings' **Model**, else the one a new session starts on), at medium effort: ordering a review is reasoning, not a summary, so not the small model. A Claude Code or Codex default answers it as a one-off, as Generate does; an agent that runs whole turns only (ACP agents, Antigravity) can't, and **Choose a model in Settings to write guides.** is shown.
- **What it's shown**: the title, the description and commits' subjects (fenced with `untrusted()`, as all of it is: a pull request is its author's text), the list of every changed file with its counts, and the diff, redacted (as Generate's diffs are), within 140,000 characters (about 60,000 tokens: diffs measured 2.1 to 2.4 characters a token, each line after its line number). Files people wrote share it: the small ones are read whole, smallest first, and the larger ones each get the same share of their first hunks, at most 20,000 characters; only when that share would be under 2,000 characters are the largest left out. (Taking the smallest whole until the budget ran out left an 82-file pull request's core files unread, and the guide could only name them.) Never read: generated, lock, vendored or minified files (`linguist-generated` or `linguist-vendored` in the root `.gitattributes` of the folder's checkout, not of the pull request's head: a pull request that changes those rules is read by the checkout's; lockfiles by name, `vendor/`, `node_modules/`, `dist/`, `*.min.*`, generated names such as `*.pb.go`), which are listed with their counts and named as not read. GitHub's own "generated" mark isn't in its API, so it isn't used. No tools: it writes JSON Lines, one stop per line, which Cavvy checks against the diff (a spot on lines not in it points at the file only; a path not in it is dropped). Files no stop covers go to **Everything else**, worked out by Cavvy.
- **Cost and time**, measured on public `cli/cli` pull requests (2026-12-03, Claude Code 2.1.325 as a one-off with Cavvy's arguments, `scripts/guide-bench.ts`; first stop with Claude Code asked to stream, see the open questions). Cost at the prices in `src/providers/anthropic-models.ts` (per million tokens, in / out: Sonnet 5.5 $2 / $10, Opus 5.5 $4 / $20, Haiku 5.5 $0.10 / $0.50):

  | Pull request | Model | Tokens in / out (thinking) | First stop | Whole guide | Cost |
  |---|---|---|---|---|---|
  | #15065: 2 files, +111 −4 | Sonnet | 6,700 / 530 (0) | 3.3 s | 4.6 s | $0.02 |
  | #14954: 27 files, +1,570 −142 | Sonnet | 46,800 / 2,200 (0) | 3.5 s | 14.9 s | $0.12 |
  | | Opus | 46,800 / 3,500 (590) | 11.5 s | 31.9 s | $0.26 |
  | | Haiku | 46,900 / 2,600 (0) | 3.2 s | 12.0 s | $0.006 |
  | #15078: 82 files, +10,762; a third of its hand-written diff shown | Sonnet | 65,200 / 3,700 (0) | 3.9 s | 22.4 s | $0.17 |
  | | Opus | 64,200 / 4,900 (1,200) | 15.0 s | 40.5 s | $0.36 |
  | | Haiku | 64,300 / 4,600 (0) | 3.6 s | 19.0 s | $0.009 |

  So the most a guide reads is about 65,000 tokens (the budget, the file list and the description), and the most it wrote was 4,900, thinking included. The request's output cap stays 10,000: these runs went through Claude Code, which thought little; a model asked over its API at medium effort thinks more, and a guide cut by the cap loses its last stops. The ceilings: Sonnet about $0.23, Opus about $0.46, Haiku about $0.01. Claude Code reports about 1.75 times these, as it writes the request to its one-hour cache (twice the input price), which nothing reads again; on a plan it's counted as the plan counts it. Sonnet ordered the large pull request best (its contract, the risky clean-up, then callers, graders, tests, docs); Opus found the subtlest risks (a race in a key-typing loop the description says wasn't tried); Haiku's were usable but began the large one with its docs.
- **Time**: as measured above, 5 to 40 seconds. It's given 3 minutes (4 for an agent CLI, which starts a process of its own), then fails as timed out. Claude Code and Codex end other one-offs after 2 minutes (`ONE_OFF_TIMEOUT_MS`); a guide's gets the guide's limit instead (`oneOffTimeoutMs`, #465).
- **Kept**: `~/.cavvy/github/guides/<owner>/<name>/<number>/<head>-<merge base>.json`, so a base that moved (the same head, a new merge base) gets a guide of its own. The window asks for a guide with the head and the base branch it has (`GhPrDetail.base.ref`), and the merge base when it has read the whole diff for that head (`GhPrDiff.base` of the "all" range; another range's `base` is the commit it's compared with): a guide is current when its head matches and its merge base does, or, without the merge base, its base branch. GitHub's API has no merge base of a pull request (checked by introspection: `baseRefOid` is the base branch's tip), and working it out means fetching, so the base branch is what's always compared: a retarget always changes it. The latest five heads of a pull request are kept; guides of pull requests closed more than 30 days are removed when another is written.

## The contract

Committed with this spec, so the pieces can be built side by side.

- **`src/github/types.ts`**: every shape (pull requests, checks, threads, merge state, stacks, diffs, views, guides, issues, issue forms, reactions, milestones), the error codes (`GhErrorCode`), the built-in views, and `GitHubApi`, the core's seam: what the server's handlers, the agent's tools and the guide call to reach GitHub.
- **`src/github/api.ts`**: `githubApi()`, the factory every caller uses for the real `GitHubApi`. A stub until piece 1 builds it; the others code against the interface with a fake.
- **`src/github/guide-contract.ts`**: `GuideHost`, what the engine gives the guide (the project's model and a one-off request to it, events to windows, where guides are kept), and `MakeGuideRpc`, what the guide gives the engine back (`githubGuideRpc`). Not re-exported to the GUI.
- **`src/github/tool-contract.ts`**: the agent tools' names, MCP names, category, input schemas, and their permission class (`autoAsks`, `noGrant`, `ruleKey`), with `githubCallMatches()` to read it.
- **`src/util/untrusted.ts`**: `untrusted()`, the fence for other people's text going to a model, and `UNTRUSTED_NOTE`, built and tested here (`test/untrusted.test.ts`) so every piece uses the same one.
- **`src/server/protocol.ts`**: the `github.*` methods, the `github.pr`, `github.guide` and `github.auth` events, and `GhWhere`, the address of a call (folder, session for routing, repository). The types are re-exported from there, so the GUI imports them from `@shared/protocol`.

Methods (each takes the folder, an optional session id to route it to the session's machine, and the repository; the saved views' take none, being the connected Cavvy's own):

| Method | Does |
|---|---|
| `github.context` | Repositories, login, permission |
| `github.signIn` | A sign-in from the page; `github.auth` when done |
| `github.views`, `github.saveView`, `github.deleteView` | Saved views |
| `github.prs`, `github.issues` | A page of a list (`limit`; 0 for the count only) |
| `github.pr`, `github.issue` | One |
| `github.prCommits` | Its commits, for the commit menu |
| `github.prDiff` | The diff, by head and range, a file at a time when asked (`lines`, `path`, `full`, as `session.gitChanges`); `whole`, each file's diff to its last line, as Files asks for it (unset, a file stops at 1,500 lines, as the guide and the agent's tools read it) |
| `github.prWatch` | On while a window shows it; `github.pr` events then |
| `github.prAction`, `github.issueAction` | Everything that changes one (`GhPrAction`, `GhIssueAction`); answers with it as it is after |
| `github.prViewed` | GitHub's viewed state of a file |
| `github.checkLog` | A check's log |
| `github.candidates`, `github.labels`, `github.milestones` | Pickers' searches |
| `github.guide`, `github.writeGuide`, `github.cancelGuide` | The review guide, routed to `githubGuideRpc`; `github.guide` events while it's written. The first two take the head, `baseRef` (`GhPrDetail.base.ref`) and, when the window has the whole diff, `mergeBase` (`GhPrDiff.base` of the "all" range); the events carry the base they're for, and a window on another base ignores them |
| `github.createIssue`, `github.issueTemplates` | New issues; templates are Markdown ones and forms, with whether blank issues are allowed and the contact links |
| `github.issueWorktree` | An issue's worktree for a new session (a pull request's stays `git.prWorktree`) |

Errors are `RpcError`s whose code is a `GhErrorCode`; the message is written for the user. A piece that needs the contract changed says so to the others before changing it; the server piece makes the change.

## Work breakdown

Four pieces, built at once, each on its own branch into `feat/pull-requests`, each owning its files. The real GitHub tests run against the private throwaway repository, never a public one, and with a test HOME's gh where a CLI is involved (AGENTS.md).

### 1. Server: GitHub core and RPC

Owns: `src/github/` except `guide*.ts`, `types.ts` and `tool-contract.ts` (`gh.ts` running gh with runGh's rules and classifying failures into `GhErrorCode`; `queries.ts`; `parse.ts`; `prs.ts`, `issues.ts` (templates: Markdown ones from GraphQL, forms and `config.yml` from `.github/ISSUE_TEMPLATE` over REST), `diff.ts` (the fetch into `refs/cavvy/pr/<n>/…`, as `git-pr.ts` fetches, and Git's diff from the merge base with `git-changes.ts`'s guards; GitHub's copy for untrusted folders, failed fetches, shallow and partial clones), `stack.ts`, `views.ts`, `watch.ts` (the server's light poll), `auth.ts` (the page's sign-in, reusing `src/agent/sign-ins.ts`'s flow), `api.ts` (`githubApi()`, replacing the stub)); `src/server/github-rpc.ts`; **all of `src/server/engine.ts`'s changes**: the `github.*` cases (one block, calling `github-rpc.ts`, and routing the three guide methods to piece 2's `githubGuideRpc`), and the `GuideHost` it hands that (the project's model as `suggestBranch` picks one, the one-off request, events to the windows that asked); a range diff exported from `src/server/git-changes.ts` if it has none; `src/github` added to `test/perf-rules.test.ts`'s `spawnSync` check (owner's review); `scripts/probes/github.ts` (records fixtures through the scrubber); `test/github-*.test.ts` and their fixtures.

Depends on: the contract.

Tested: unit tests on recorded, scrubbed GraphQL and REST answers (every state of the merge box, stacks of both kinds, threads outdated and resolved, issue forms, errors: signed out, SSO, rate limit, not found, network); the fetch in a shallow clone, a partial clone and an untrusted folder (GitHub's copy each time, with its reason), and the refs removed once the pull request closes; a script (`bun scripts/github-e2e.ts --repo <owner/name>`) that runs every action against the throwaway repository and reads the result back: comments, a pending review with line and range comments submitted three ways, reviewers asked and un-asked, viewed and unviewed (checked on github.com too), each merge method, auto-merge on and off, update branch, a three-deep stack merged bottom-up with and without branch deletion, issues opened, labelled, assigned, closed each way, reopened. Then in the app, with piece 4.

### 2. Review guide

Owns: `src/github/guide.ts` (prompt, budget and what's read first, JSON Lines parsing, checking spots against the diff, Everything else), `src/github/guide-store.ts` (the cache), `src/server/github-guide.ts` (exports `githubGuideRpc: MakeGuideRpc`: cancelling, timeouts, sending `github.guide` through `GuideHost.emit`), `test/github-guide*.test.ts`. It doesn't edit `engine.ts`: the model and the request come through `GuideHost`.

Depends on: the contract (`GuideHost`, `GitHubApi.prDiff`, `GhGuideState`); until piece 1 lands, a fake `GuideHost` with a fake `GitHubApi` over diffs in fixtures.

Tested: unit tests with the mock model (`scripts/mock-llm.ts`): budget cuts, lockfiles and generated files left unread, bad lines, spots outside the diff, a stale guide's changed files, cancel, timeout; with real models on throwaway pull requests (a small one, a 300-file one): time, tokens in and out, thinking and cost recorded in this page (replacing the worked-out ceilings), the guide read for sense. In the app, with piece 4: write, push a commit, see it stale, update, fail with no model, stop.

### 3. Agent tools

Owns: `src/tools/github-tools.ts` (with `githubServerTools(run)` for the MCP server); their registration in `src/tools/index.ts` and in `src/agent/agent.ts`: `selfChecked(githubServerTools((tool, input, signal, callId) => this.runServed(…)))` as `browserServerTools` is, a `servedGithubName` in `runServed`'s `served` chain, and the instructions with `UNTRUSTED_NOTE`; the line in `src/backends/claude-code.ts`'s `hookCallback` that skips Cavvy's own served tools (the GitHub ones join it); `src/agent/system-prompt.ts` (one line); `src/permissions/checker.ts` (the table under Agent tools: writes as GitPush's path, every write in `ONE_CALL_APPROVAL`, `autoAsks` by repository visibility, `noGrant` with no suggestions and asking past allow rules in Auto, the `ReviewPullRequest(comment)` rule, nouns); the prompt headings in `src/ui/app.ts` and `src/server/runtime.ts` (beside `GIT_TOOL_HEADINGS`); the GUI's words and icons for them (`gui/src/lib/tool-words.ts`, `gui/src/lib/run-summary.ts`, `gui/src/components/blocks/Activity.tsx`); `test/github-tools.test.ts`, additions to `test/checker.test.ts`.

Depends on: the contract; piece 1's `githubApi()` to run for real (a fake `GitHubApi` until then).

Tested: unit tests for each tool and each mode, Cavvy's own and through MCP: Manual asks for every write; Plan refuses writes and allows reads (a merge through `mcp__cavvy__merge_pull_request` in Plan is refused); Auto asks every time for merging, approving and requesting changes, past an allow rule, and for comments on a public repository, and lets the reviewer decide a comment on a private one; no "Don't ask again" on those, and the review's grant allows comment reviews only; a yes covers only its call; a moved head refuses an approved merge; a URL naming another repository is refused for writing in every mode, Bypass included, and read; Claude Code's hooks run once for a served GitHub tool; outgoing text redacted; incoming text fenced. Then for real in a scratch clone of the throwaway repository: Cavvy's own model and Claude Code (through MCP, test HOME) each asked to comment, review with line comments, fix a failing check from its log, and merge, in each permission mode, checking what the prompt showed against what landed on GitHub.

### 4. GUI

Owns: `gui/src/components/github/` (the page, lists, views, the pull request and its tabs, merge box, reviewers, stack strip, guide, issues, new issue and its forms, sign-in); `gui/src/state/github.ts`; `gui/src/lib/github-*.ts` (the drafts' adapter onto `DiffView`'s comments, list keys); `gui/src/styles/github.css`; the entries in `App.tsx` (a lazy chunk, as Settings'), `state/ui.ts`, `Sidebar.tsx`, the command palette, `Home.tsx`, `PublishStatus.tsx`, `GitBranches.tsx`, `PublishDialog.tsx`'s toast; the two actions in `src/keybindings/actions.ts` (checking ⌘⇧I is free in the built app: Electron's developer tools take it in development builds); GitHub data for `bun run gui:demo` (in the mock server), so screens and screenshots work before piece 1 and without a real account.

Depends on: the contract; real data from piece 1 for the end-to-end test.

Tested: built app, isolated (`CAVVY_HOME=… CAVVY_ELECTRON_USER_DATA=… CAVVY_NO_KEYCHAIN=1 …/cavvy-desktop`), on a clone of the throwaway repository: every row of every table above, done as a user does it, including signed out (test HOME), offline (network off mid-review), a push to the pull request while reviewing, a 300-file pull request, reloading the window mid-review (drafts still there), and a fork's pull request; `test/perf-gui.test.ts` and `perf:budgets` with the page open and closed.

### Then

On the integration branch, once all four are in: review it as a whole, test it in the app against `main`, add the page to [git.md](git.md) where it mentions pull requests, and merge it with a merge commit.

## Open questions

Each is for the piece named to settle by trying it on the throwaway repository, then to write the answer here.

Settled by piece 1 on the test repositories (gh 2.103.2, 2026-12-03):

- **A comment added to a pending review started on an older commit** lands on the pull request's *current* head: GitHub numbers its lines from the latest version (its `commit` and `originalCommit` are the new head), and moves the review's earlier comments onto the new head's lines too (a comment on old line 5 became line 7 after two lines were added above it), while the review itself keeps its old `commit`. So comments are numbered from the latest version; a draft whose `head` isn't the current head is refused (`stale`). "Your review" above says what the user sees.
- **After a force push, the head you last reviewed can still be fetched** by its id (`git fetch <url> <sha>`), and REST's compare takes it too (`compare/<old>...<new>`, status `diverged`). How long GitHub keeps it isn't documented; when it's gone, **Since your review** is greyed (`not_found`, "That version is gone").
- **A stacked pull request whose base branch `deleteRef` deletes after the merge is closed, not moved**: GitHub moves it onto the merged one's base only when the merge itself deletes the branch (the repository's "Automatically delete head branches"). So **Delete branch** moves the ones based on it first (`updatePullRequest` to the merged one's base), then deletes it.
- **Comments on lines outside GitHub's hunks**: `addPullRequestReviewThread` answers `thread: null`, without an error, and nothing is added; a line inside a hunk, context lines included, is taken. So lines GitHub's diff doesn't have (Show N hidden lines; context Git shows that GitHub's diff, with whitespace shown, doesn't) can't take comments, and the server refuses such a draft (`invalid`, "GitHub takes comments only on lines in its diff.") rather than report it saved.
- **While a review is pending, GitHub takes replies and line comments only into it**: a reply sent without the review's id joins the pending review, and REST's reply and a submitted one-comment review are refused ("can only have one pending review per pull request"). So a reply or line comment "posted now" is refused (`conflict`) while a review is pending, never slipped into it; a top-level comment still posts at once. A line comment posted now is a review of one in a single request (`addPullRequestReview` with its thread and the COMMENT event; `GhPrAction` `lineComment`), so nothing sent meanwhile (a reply into "the review in progress") can join it. A file comment can't go in one request (a review's `threads` take no file comments), so it's a review of one, started, filled and submitted.
- **A review sent in one request places its lines on the commit it names** (`commitOID`), not on the current head as a pending review's added comments are: a comment on line 5 of an earlier commit stayed on that commit's line 5. So a review or line comment sent whole lands where its lines were numbered.
- **A reply in an existing thread** (no new thread, no new top-level comment) is seen by the watch's light read: the window had it within a minute on the test repository.
- **GitHub's search lags a new pull request** by a few seconds: a list read right after opening one may not have it yet.
- Not settled: **whether `markFileAsViewed` works for someone without write access** needs a second account (the test repositories have one). The Viewed box still assumes yes; an error says why if not.

- ~~How long a guide takes, per model and size.~~ Measured: 5 to 40 seconds (Cost and time, above). (2)
- ~~Whether an agent CLI's one-off streams its words or arrives whole.~~ Whole, today: Claude Code's one-off (`src/backends/claude-code.ts`) reads only the CLI's final `result`, and Codex's (`src/backends/codex.ts`) only completed messages, so with a CLI the stops all appear at the end (measured: no text before the answer, 14.9 s on #14954 with Sonnet). Claude Code can stream them: asked with `--include-partial-messages`, the first stop came at 3.5 s of 14.9 s. The page handles both. The guide's one-off asks for its words as they come (`streamOneOff`, #465): Claude Code then passes `--include-partial-messages`, and Codex sends its answer's deltas. (2)
- ~~Whether a guide's cost appears in Usage.~~ No. Usage reads Cavvy's session transcripts and Claude Code's and Codex's own session files (`src/server/usage-reader.ts`); a guide is in none of them (a CLI's one-off runs with `--no-session-persistence` or an ephemeral thread), and Claude Code's one-off doesn't return its usage either. The guide shows its own cost when it's known. Counting it under the project needs Usage to read the kept guides' `tokens` and `cost`, and the CLIs' one-offs to return their usage: left for its own pull request. (2)
