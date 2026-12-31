# Antigravity

Cavvy can run Google's Antigravity CLI (`agy`) with your Antigravity plan, the way it runs [Claude Code and Codex](subscriptions.md). `agy` works as it does when you run it yourself: its own tools, models, modes, permission prompts, settings and skills, signed in its own way. Cavvy shows what it does, passes on its questions, and adds only its own tools.

## Setup

1. Install [Antigravity's CLI](https://antigravity.google/docs/cli), run `agy` once and sign in there (Google's own sign-in).
2. In Cavvy, `/login antigravity` (`cavvy auth add antigravity` from a shell, or **Use my Antigravity plan** in the desktop app's Settings → Providers). Cavvy runs `agy models` to check that it's installed and signed in, then turns it on.
3. Pick a model in `/model`, like `antigravity:gemini-4-neon-medium`. The list comes from `agy models`, and each model id names its effort (`-low`, `-medium`, `-high`), so Cavvy's effort setting isn't used.

## How it works

- Each Cavvy session gets one `agy acp` process in the session's folder, kept between turns, speaking the [Agent Client Protocol](https://agentclientprotocol.com). Your next message continues the same Antigravity conversation, also after a restart. If that conversation is gone, a new one starts with the conversation so far as context.
- When its connection drops, Antigravity tries again without saying so over ACP, and writes the reply again from its start. Cavvy reads that from Antigravity's log (`--log-file /dev/stderr`): it shows that it's retrying, and the new reply takes the cut one's place. So these sessions leave no log of their own in `~/.gemini/antigravity-cli/log`.
- **Modes.** Each of Cavvy's modes is one of `agy`'s own:

  | Cavvy mode | `agy` |
  |---|---|
  | Manual | Its default mode: it asks before edits and commands. |
  | Accept edits | `accept-edits`: it edits without asking, and asks before commands. |
  | Auto | `auto`: its own reviewer approves edits and safe commands, and it asks before anything it can't undo. Where your account doesn't have it, `agy` runs as in Manual, and Cavvy says so. |
  | Plan | `plan`: it plans before it changes anything. |
  | Bypass | Started with `--dangerously-skip-permissions`: it asks nothing. |

  A mode change takes effect from your next message. A stricter one while it works stops the turn, and it goes on under the new mode. Switching to or from Bypass restarts `agy` on the same conversation. A sub-agent runs in the session's mode too, also [a read-only one](sub-agents.md).
- **Permission prompts** are `agy`'s own: you see its question with Allow and Deny, and Cavvy's rules decide none of it, except on Cavvy's tools (below). Your `agy` settings and rules apply as they do in a terminal. A Deny with a note sends the note to `agy` as your message, and it goes on with it. A Deny without one stops the turn.
- **Plans.** In Plan mode, the plan `agy` writes comes up as a plan to approve once its turn is over, as Claude Code's does: approve it and `agy` goes on in the mode you picked, or say what should change and it presents the plan again. In another mode, a plan it asks you to review shows in the conversation, and you answer it with a message. Where nobody can approve (`cavvy -p`, the SDK, a sub-agent), the plan is its answer.
- **Its questions and steps.** A question `agy` asks you (its `ask_question`) is Cavvy's question card, with its choices and room to type your own; your answers go back to it and it goes on in the same turn. Skip tells it you skipped. Its step list (`update_steps`) is the Steps tray above the message box. A skipped or failed step counts as finished and says which.
- **Its other tools** show as the tools that do the same: a web search, a subagent, a background task, a schedule, a workflow. A workflow asks first with the script it would run. A `schedule` timer keeps the turn running until it fires, as it does in a terminal.
- **Cavvy's tools.** The agent gets the tools Claude Code and Codex get from Cavvy, on Cavvy's MCP server: the browser, the simulator, [the apps on your Mac](computer-use.md), delegation to other models, secrets, sign-ins, schedules, pull request watches, themes, your other sessions and your servers. `agy`'s mode decides on them, as [Claude Code's and Codex's](subscriptions.md#cavvys-tools) do. It asks about every one that acts, in Auto too (seen on 1.6.7): you get one card, and **Always allow** on it stops the next ones. Tools that only read run without asking, and so does a command with a secret in Auto, as `agy`'s own commands do. Your rules and hooks for these tools apply. Delegation, schedules and watches ask as `agy`'s own prompt. The instructions for the tools go to `agy` with a conversation's first message (about 1,500 to 2,500 tokens), because it reads an MCP server's own only once it uses one of its tools.
- **Skills and commands.** `agy`'s own (those in `~/.agents/skills` and its other folders) show in the `/` menu, and `/name` goes to `agy` as you typed it, also for one of Cavvy's skills that `agy` has under the same name. Cavvy's other skills are added to your message, as for other models.
- **`/compact`** is `agy`'s own: it summarizes the conversation and goes on from the summary, with your instructions if you add any. Cavvy doesn't compact an `agy` conversation by itself, at a threshold or when idle.
- `esc` stops the turn at once. The process stays for the next one.
- **Steer** (a message you send while the turn runs) goes to `agy` at once, as a second prompt: it ends what it was doing there and goes on with the work and your message, as one Cavvy turn. While it waits for your answer to a question or a permission prompt, `agy` takes no message: one you send then waits in the queue and goes once you've answered.
- **Images and PDFs.** Images go in the message. A PDF is written to a folder only you can read and linked in the message, and `agy` reads it there without asking. Only its Gemini models read PDFs: with another, a message with a PDF can't be sent until you remove it. The files are kept while the session is open and deleted when it closes or Cavvy quits. Steering messages carry them the same way.
- Changing the model switches it in the running conversation.
- **Fork and rewind.** Cavvy uses [native forks](acp-agents.md) when `agy` offers them and the fork point matches its conversation. Rewinding starts a new conversation with the history up to that point.
- **Titles.** `agy` can't answer a one-off request, so with no `smallModel` set, a session is named after its first prompt.
- Usage is recorded in tokens only. It's covered by your plan, so no dollar cost is recorded.

## Plan limits

Antigravity's plan has a weekly and a 5-hour limit for each group of models (Gemini; Claude and GPT), and a group's models share them. Cavvy asks `agy -p /usage --output-format json`, which agy 1.5.20 answers by itself with no turn and no tokens, and `agy models` to know which models each group names. It asks when the rail's plan card or Settings → Usage opens, and every ten minutes while a window is connected, as for Claude Code (subscriptions.md). Each check starts agy for about 8 seconds (about 200 MB, measured). agy refuses a model name that doesn't exist before it runs `/usage`, so Cavvy can't guard it that way: it checks the answer instead, and an answer that isn't `/usage`'s own (a turn, or tokens used) isn't read, and agy isn't asked again until Cavvy restarts.

The rail shows the fullest limit that still lets turns run ("13% of the Gemini 5-hour limit"). A group whose limit is used up stops its own models only: it's said in amber ("Gemini limit reached, resets 11:49 AM"), and a session on one of its models says so. Once every group has a limit used up, the plan is at its limit, in red, until the first group's lifts.

## The agent's credentials

Cavvy never reads, copies or stores Antigravity's sign-in. It starts your installed `agy` with the same environment as any child process, minus Cavvy's own provider keys, and doesn't offer it Cavvy's file system or terminal over ACP. Whether it's signed in comes from what `agy models` prints. Signing in and out (`/logout` inside `agy`) is Antigravity's own.

## What isn't available

- Several accounts.
- Cavvy's permission rules and hooks on the agent's own tool calls (they run on calls of Cavvy's tools).
- Importing its conversations, and its usage logs.
- One-off requests (titles, goal checks, summaries): set `smallModel` to another provider's model.
