# The terminal app

## Basics

- `@path` attaches a file (completion included); `!cmd` runs a shell command yourself; `#note` saves a memory; `/` opens commands.
- `esc` interrupts; type while it works and `enter` steers: your message joins the running turn at its next step. `tab` queues it for after the turn instead (the `followUpBehavior` setting swaps the two; the prompt says which key does which). A model that can't take messages mid-turn queues them either way. While messages are queued, `esc` takes back the latest one into the prompt instead (one per press), and interrupts once nothing is queued; after an interrupt, anything not yet sent goes back to the prompt; `ctrl+o` toggles verbose output; `ctrl+t` toggles the todo list; `ctrl+g` opens `$EDITOR`; `ctrl+s` stashes the prompt for later: it stays put until you bring it back, with `ctrl+s` on an empty prompt (the newest) or from `/stash`, which lists them all to bring one back or remove it; `↑`/`↓` history.
- For a newline in the prompt, type `\` then `enter`, or press `ctrl+j`. `shift+enter` works too in terminals that support the kitty keyboard protocol, which Cavvy turns on while it runs; in other terminals it usually sends the message instead.
- Cavvy takes over the terminal window: it clears the screen and scrollback when it starts, keeps the spinner, prompt and status line on the bottom rows (the reply and running tools follow the conversation above them; when a turn ends, the conversation is brought back down to the prompt), and lets the conversation scroll into the terminal's own scrollback (so scrolling, selecting and copying work as usual, and the conversation stays there after you quit). When the window is resized, it clears the screen and scrollback again and lays everything out at the new size.
- Sessions are saved per project. Resume them with `-c` (latest), `-r` (picker) or `/resume`. `--append-system-prompt` applies to the run you give it on, a resumed session included, and isn't saved with the session.
- `--max-turns n` stops each prompt after n model turns, in the TUI as with `-p`; send another message to let it continue.
- Jupyter notebooks: `Read` shows each cell with its id, and the `NotebookEdit` tool replaces, inserts or deletes a cell by that id (replacing a code cell clears its outputs). It asks for permission like any other edit.
- `/rewind` (or `esc esc` on an empty prompt) goes back to before one of your prompts: restore the files changed since then, the conversation, or both. The prompt goes back in the input box to edit and resend. In a trusted Git project, every file that changed since that prompt started is put back from its [turn snapshot](git.md#rewinding-files), whoever changed it: Cavvy's edit tools, shell commands, Claude Code, Codex, the other agent CLIs, or you. `/rewind undo` (or the first row of `/rewind`) puts them back as they were just before the restore. Elsewhere, and when the snapshot can't be used (it's missing, incomplete or pruned, or another session is working in the same repository, which the dialog says), only what Cavvy's edit tools changed is restored: before an edit tool first changes a file during a prompt, Cavvy saves a copy in `~/.cavvy/projects/<project>/file-history/<session>/` (private to you; files over 10 MB aren't saved), so it works after `-c`/`-r` too; files changed outside Cavvy since it last wrote them are listed and need a second yes, since that restore can't be undone. If a file can't be restored the conversation is kept, so you can try again. Prompts from before a `/compact` can't be rewound to. Both kinds of history are deleted 30 days after the session was last used.
- `/fork` (GUI or terminal) continues in a new session from the latest finished response. In the GUI, use **Fork from here** on an earlier response or ⌘K → **Fork session**; **Forked from …** opens the original. The terminal prints its `/resume <id>` command. A fork keeps the conversation, timeline, frozen system prompt, and current model, effort, permission mode and speed, with the title "Fork of <title>". Spend starts at zero; queues, shells, delegated tasks and file history aren't copied. Rewinding before the fork restores only the conversation and files changed by the fork itself; earlier file changes can only be restored from the original. Imported CLI responses can be forked too, while their original rewind restrictions remain. Running turns and turns before the last compaction can't be forked. Claude Code (`--resume --fork-session`) and Codex (`thread/fork`) copy eligible backend sessions on next use: both sessions first persist a marker preventing either from continuing the shared backend in place. For an earlier cut or a busy original, the fork instead starts a fresh backend with conversation context.

## Commands

Commands: `/help /model /login /account /logout /providers /fast /effort /permissions /mode /plan /clear /compact /summary /cost /queue /stash /tasks /context /status /resume /rewind /fork /rename /export /copy /goal /init /review /memory /config /thinking /mcp /plugin /agents /skills /keybindings /hooks /trust /todos /bashes /loop /schedules /secrets /sign-in /add-dir /doctor /exit`.

`/tasks` lists what a session has running in the background (shells, monitors, sub-agents); `/tasks stop <id>` stops one and `/tasks stop all` stops them all (in the app: **Stop all** over the running commands in Background when there's more than one, and `/tasks stop all` typed there at any time). Esc stops only the current turn.

On Linux, stopping them all also ends what the session's commands started and left running outside Cavvy, such as a server started with `nohup`, and names what it ended. That covers what a session's model ran, whether Cavvy runs its commands itself (a model used through its API, its sub-agents) or an agent CLI such as Claude Code does, and your own `!` commands. (Codex ends what its commands leave when they finish, so there's nothing of its to find.) It doesn't cover a program that replaced its own environment. Nor anything where Cavvy itself is a container's first process: there, what a command leaves behind is handed to Cavvy and can't be told apart. Anything later started from such a process goes with it: if a command started a tmux server, its windows are ended too, yours included.

Custom commands are markdown files in `~/.cavvy/commands/` or `.cavvy/commands/`. The body is the prompt; `$ARGUMENTS` and `$1`…`$9` are substituted; `commands/git/pr.md` becomes `/git:pr`.

## Status line

```jsonc
{ "statusLine": { "command": "~/.cavvy/statusline.sh" } }
```

The command gets `{session_id, cwd, model: {id, display_name}, permission_mode, cost_usd, context_tokens, context_window}` as JSON on stdin. The first line it prints replaces the right side of the footer. It runs at most every 2 seconds and is killed after 3. Colors are kept; any other escape sequence is stripped.

## Keeping the computer awake

While a turn or a delegated task runs, the computer doesn't go to sleep on its own (the display still can, except while an agent uses the Mac's apps): see [the desktop app's notes](desktop.md#using-it). `"keepAwake": false` in your user `settings.json` turns it off.

## Notifications

When the terminal window isn't focused, Cavvy lets you know when a turn that took 30 seconds or more finishes, when it's waiting for you (a permission prompt, a question, or a plan to approve), and when a turn stops with an error.

```jsonc
{ "notifications": "auto", "notifyAfterSeconds": 30 }
```

| `notifications` | How |
|---|---|
| `auto` (default) | A desktop notification in terminals known to show one (iTerm2, WezTerm, Ghostty, kitty, foot), otherwise the terminal bell. |
| `terminal` | The terminal's notification sequence: OSC 9, or OSC 99 in kitty. |
| `bell` | The terminal bell. |
| `system` | `osascript` on macOS, `notify-send` on Linux. The bell if that fails. |
| `off` | Nothing. Notification hooks still run. |

`/config` switches between them. Focus comes from the terminal's focus reporting. If the terminal doesn't report focus, prompts and errors always notify, and so do turns over the time limit. Nothing is notified in `-p` mode. Messages are short ("Cavvy: done (2m 10s)", "Cavvy: waiting for your approval") and never include tool input.

Inside tmux, `auto` uses the bell, which tmux passes on to your terminal. `terminal` wraps the sequence for tmux passthrough, which works only with `set -g allow-passthrough on` (tmux 3.3 and later; `on` passes it only from a visible pane, `all` from any pane). For focus reporting inside tmux, also `set -g focus-events on`.
