# Pull requests and issues

**Pull requests** and **Issues** in the desktop app's sidebar (and in the command palette) show the project's GitHub repository: read, review and merge there, and hand the work that's left to an agent.

They need the GitHub CLI, signed in (`gh auth status`), a remote on github.com, and a folder you trust. Everything goes through `gh` as your GitHub account, on the machine the project is on, so a project on a [server](servers.md) uses that server's sign-in. Cavvy keeps no token of its own.

## The lists

- The first view is what's open, in three parts: **Needs your review**, **Yours** and everything else. The others (Yours, Merged, Closed; for issues, Assigned to you) are GitHub searches.
- The box above filters with GitHub's own search words: `label:bug author:ann`. It only ever searches this repository.
- What was open last time shows at once while GitHub is asked again (`~/.cavvy/github/lists.json`, the last 30 repositories). **Open project…** in the project menu adds a folder.
- A filter can be saved as a view. Views are kept per repository, on the machine the project is on (`~/.cavvy/github/views.json`).
- Each pull request shows its checks as a ring, and what its reviews come to.
- **Stacks**: one whose base is another open one's branch sits on it, and is listed joined to it. GitHub has no record of this, so Cavvy reads it from the branches' names. Forks don't count, and only the 100 most recently changed open pull requests are looked at.

## A pull request

- **Overview**: the description, the conversation, reviewers, labels, assignees, the issues it closes, its stack, and whether it can merge. Reviewers, labels and assignees change where they're shown.
- **Files**: the diff, unified or side by side. Click a line (or drag over several) to comment. A comment goes at once, or waits for your review; waiting ones are kept in the app until you send them. **Viewed** is GitHub's own mark, so it's the same on github.com, and a file that changed since says so.
- **Checks**: by workflow, with when each ran. A failed GitHub Actions job shows the end of its log and can run again. Checks from elsewhere link to their page.
- **Guide**: an ordered tour of the changes, written by a model when you click **Write a guide**, never by itself. See below.

**Review** sends your comments with a verdict. It's for the commit you were looking at, and is refused once newer ones are there. A waiting comment whose lines have changed since goes into the review's text, so it isn't lost. GitHub doesn't let you approve your own pull request, and refuses a review while you have an unfinished one on github.com.

### Merging

The card says what stands in the way. **Fix** (failed checks), **Address** (open threads) and **Resolve** (conflicts) open a session on the pull request, in a worktree of its own, with the request in the message box for you to read and send. **Work on this** does the same without a request. They check it out as [Work on a pull request](git.md#working-on-a-pull-request) does, with the same rules for forks.

- It merges the commit on screen into the branch on screen: if either changed since, it's refused, and the page shows how it is now.
- **Merge when ready** turns on GitHub's auto-merge, where the repository allows it. With a merge queue, merging adds it to the queue.
- **Delete branch after**: pull requests stacked on it are first moved to its base, since GitHub closes a pull request whose base is deleted. If one can't be moved, or the branch was pushed to since the merge, it stays and you're told. A merge GitHub does later leaves the branch, unless the repository deletes them itself.
- **Merge past the requirements…** is there when GitHub lets you, as an admin.

### Guides

The model is the project's default one (Settings → Models). It's shown the title, description and changes, redacted and cut to about 90,000 characters, and answers with steps that name the changes they cover. Changes it named nowhere come last, under **Everything else**, so none goes unseen. A guide is kept with the commit it was written for; when newer commits arrive the page says so and offers to write it again.

What it says is a model's reading, not a review: nothing is approved or posted by it.

What looks like a key or token is shown hidden, so text with one in it is edited on GitHub: saving it from here would lose it.

## Issues

Read, comment, edit, label, assign, close as done or not planned, reopen, and open new ones. **Start a session** opens one with the issue in the message box.

## What agents can do

Cavvy's own models have these tools, and Claude Code, Codex and the other agent CLIs get them from Cavvy as `read_pull_request`, `comment_on_pull_request`, `update_pull_request` and `merge_pull_request`.

| Tool | What it does | Asks |
|---|---|---|
| `ReadPullRequest` | State, checks, reviewers, stack, description, open review threads, latest comments | Never |
| `CommentOnPullRequest` | Comments on the conversation or on lines, or answers a thread | Yes, unless allowed |
| `UpdatePullRequest` | Title, description, base, draft, open or closed, reviewers, labels, resolved threads, updating its branch | Yes, unless allowed |
| `MergePullRequest` | Merges it, or turns on auto-merge | Every time, unless you wrote an allow rule for it |

The prompt shows the pull request, and what you approve is done to that one: a merge is of the commit and into the branch it showed, and is refused if either changed. Merging has no **Always allow**. In Auto the reviewer decides instead of you: what you asked for in your own words goes through, and what you didn't is refused (asking for a pull request isn't asking to merge it). Plan mode refuses all but reading, and Bypass doesn't ask, as with everything else. On Claude Code, Codex and Antigravity it's their own mode that decides, with their own reviewer in Auto ([Cavvy's tools](subscriptions.md#cavvys-tools)).

Opening one is `CreatePullRequest`, and following one is `WatchPullRequest`: see [Changes and worktrees](git.md).
