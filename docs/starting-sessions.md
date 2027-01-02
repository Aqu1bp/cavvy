# Starting a session

A session can start in a folder you have, in a repository cloned from a Git URL, or without a project.

## Without a project

Choose **No project** in Home's project menu, or **Start without a project** while setting up. Then send a message as usual.

Each such session gets a new folder of its own in `~/cavvy-chats`, named from its first message (`~/cavvy-chats/sort-photos-date`). What the agent makes is there. The sessions are listed together under **No project**.

With `CAVVY_HOME` set, the folders go in `<CAVVY_HOME>-chats` instead.

| Case | What you see |
|---|---|
| Setting up, with no folders to suggest | **Start without a project** has the keyboard: Enter goes on. |
| Setting up, with folders from Claude Code or Codex | The first folder has the keyboard, as before. **Clone from a Git URL…** and **Start without a project** are under the folders. |
| Home with No project chosen | The project button says "No project". There's no branch row, no terminal sessions and no question about trust. Typing `@` offers no files: there are none yet. |
| New session, from a session without a project | Home with No project, never the last session's folder. |
| A task suggested in one | Its card says "No project", with no **New worktree**. Start gives it a new folder of its own, unless you pick one. |
| The window reloads | Home is as it was, No project included. |
| Cavvy is opened again | Home is in the place used last, which can be No project. |
| `~/cavvy-chats` was deleted | Home still says No project, and the next message makes it again. |
| The folder can't be made | The message stays in the box, and an error says why. No session is listed. |
| A server with no projects yet | Home there starts with No project. |
| A server with an older Cavvy | "Update Cavvy on *name* to start without a project." Home stays as it was. |
| The session is deleted | Its folder goes only if it's empty, and only once the session can't be restored. Files are never deleted. |

Must never happen:

- Two sessions started without a project share a folder, or one starts in a folder that had something in it. (A fork or a side chat, or a session an agent starts from one, works in that one's folder, as in any project.)
- `~/cavvy-chats` shows up as a project called "cavvy-chats", is suggested while setting up, or is trusted as a whole.
- The agent is told it's in a worktree, or to make a branch.

## From a Git URL

Choose **Clone from a Git URL…** in Home's project menu, while setting up, or in the command palette. Paste the URL, check where it goes, and press **Clone**. When it's done, Home is in the new folder, and a message you'd started typing is still there.

It takes `https://`, `http://` and `ssh://` URLs, `git@host:owner/repo`, `github.com/owner/repo`, `owner/repo` (GitHub), and the address of a page in a GitHub repository. It clones on the machine Home is on. It goes beside the project you used last, or in `~/Projects` when there's none; **Change…** picks another folder.

| Case | What you see |
|---|---|
| Cloning | How far it is, and **Cancel**. |
| Cancelled | The dialog is as it was before Clone. Nothing is left on the disk. |
| Not a Git URL | "That isn't a Git URL." under the field, and nothing is run. |
| That repository is there already | "Already cloned in *folder*.", as soon as the URL is in. **Open it** (Enter) opens that one; **Clone as *name*-2** makes another beside it. In a folder macOS would ask you about first, it's said when you press Clone. |
| Something else has that name | "*folder* already exists. Choose another place." |
| Not found, or private | "Couldn't get that repository. Check the URL, and that you have access." On GitHub over https, with `gh` signed out: "If it's private, run `gh auth login` in a terminal." |
| SSH has no key for the host, or doesn't know it | What's wrong, and that the https URL may work. |
| No connection, no room, no Git | What's wrong, in one sentence. |
| The window closes meanwhile | The clone goes on, and is first in the project menu when it's done. |
| Cavvy quits meanwhile | The clone stops, and no half-made project is left under its name. |
| The repository has settings that run commands | Home asks whether to trust it, as for any folder. |
| An empty repository | It opens. |
| A server with an older Cavvy | "Update Cavvy on *name* to clone there." |

Must never happen:

- A half-finished clone under the project's name, or anything that was there replaced.
- Something in the repository runs because it was cloned, or it's trusted because the folder around it is.
- A URL that runs a command (`ext::`) or reads this machine's files reaches Git.
- A prompt nobody can see: Git fails instead.
- A password or token in a URL is shown, logged, or kept in Cavvy's own files.
