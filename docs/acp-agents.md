# Other coding agents (ACP)

Cavvy can run other coding agents you have installed, over the [Agent Client Protocol](https://agentclientprotocol.com) (ACP), the way it runs [Claude Code and Codex](subscriptions.md). The agent works with its own tools and models, signed in its own way. Cavvy shows what it does and answers its permission prompts with your rules.

Supported: OpenCode and Grok Build, described here, and Antigravity, which has [its own page](antigravity.md).

If a CLI is busy, signed out or stops answering during startup, Cavvy keeps the native conversation for the next attempt. A new conversation with the saved history starts only when the CLI reports the old one is gone, can't resume it in this folder or doesn't support resuming.

When a CLI offers `session/fork` and the fork point matches its saved conversation, Cavvy asks it to make a separate copy for each side before sending any more messages. Otherwise the original keeps its native conversation and the fork starts with the selected history. If the CLI fails to make a distinct copy, Cavvy stops before sending the prompt.

## OpenCode

### Setup

1. Install [OpenCode](https://opencode.ai/docs). Its free models work without signing in, and Settings → Providers shows it as **Free** until it is. For others, sign in there: `opencode auth login`. The free models have a usage limit: once it's reached, OpenCode waits and tries again without a word, so Cavvy shows OpenCode's reason (read from its own log, which it starts it with `--print-logs` for) and **Stop** ends the turn.
2. In Cavvy, `/login opencode` (`cavvy auth add opencode` from a shell, or **Use my OpenCode** in the desktop app's Settings → Providers). Cavvy runs `opencode auth list` to see whether it's signed in, then turns it on.
3. Pick a model in `/model`, like `opencode:opencode/big-pickle`. The list comes from `opencode models`, and model ids go to OpenCode as they are. The effort setting goes to OpenCode when the model has effort levels, and is ignored when it doesn't.

### How it works

- Each Cavvy session gets one `opencode acp --cwd <folder>` process, kept between turns. Your next prompt continues the same OpenCode session (`session/resume`, or `session/load` where that's all it offers), also after a restart. If that session is gone, a new one starts with the conversation so far as context.
- By default OpenCode asks about nothing. Cavvy starts it with its own permission config (`OPENCODE_CONFIG_CONTENT`), which makes it ask before it edits a file, runs a command, fetches, searches the web, starts a sub-agent or goes outside the folder, in every one of its agents. The same config is used in every mode, so a mode change needs no restart. Each ask then goes through Cavvy's rules and mode, as Codex's do:
  - A command is checked as `Bash`, an edit as `Edit` or `Write` of every file it names, a fetch as `WebFetch`. Anything else is checked as a tool named `OpenCode`. An edit that carries the file's new content is a `Write` of that content, and a delete or move says which it is, so a yes to one change doesn't cover another.
  - Deny rules refuse without asking. Allow rules approve. Accept edits approves an edit inside the workspace. Plan refuses edits, and also switches OpenCode to its own plan agent, which writes its plan as a reply: to go ahead with it, pick another mode and say so, as in OpenCode. Bypass approves, except a catastrophic command (`rm -rf ~`, `mkfs`), which asks.
  - OpenCode asks about every command, so a read-only command Cavvy would run for its own models runs without asking you, as with Codex.
  - OpenCode has no Auto: it has no reviewer. A session in Auto that you switch to OpenCode runs in Accept edits, and is in Auto again when you switch to a model that has it.
  - A yes is "allow once": "don't ask again" saves a Cavvy rule, never one of OpenCode's. A request Cavvy can't check (an edit that names no file, say) is refused.
- **Not covered:** OpenCode's reads, searches and file listings inside the folder run without asking, so `Read` deny rules don't stop them. A read-only agent (`explore`) is held to reads by Cavvy's checks of what OpenCode asks about.
- **The tripwire:** OpenCode merges its own config with Cavvy's, and Cavvy's wins for the keys it sets, also over a project's `opencode.json`. An allow in your own config for one of OpenCode's agents (`agent.build.permission`) can still win, though. If OpenCode edits, deletes, moves or runs something without having asked (a command that ran and then failed counts too), in any mode but Bypass, Cavvy stops the turn and says which call it was. If OpenCode doesn't stop in time, Cavvy ends the turn and stops its process.
- A project's own OpenCode configuration (`opencode.json`, `opencode.jsonc`, `.opencode/`) is loaded only in a folder you've told Cavvy you trust. Elsewhere OpenCode runs with `OPENCODE_DISABLE_PROJECT_CONFIG=1`.
- `esc` stops the turn (`session/cancel`). The process stays for the next one.
- **Steer** (a message you send while the turn runs) goes to OpenCode at once, as a second prompt. It leaves Cavvy's queue then, and shows in the transcript where it joined the turn. OpenCode folds it into the running turn: the model reads it at its next step, after the tool running now, or with one more step after the answer it's writing. Both prompts end together, as one Cavvy turn, and their tokens are counted once. Images and text files go with it. `esc` stops both.
- Usage is recorded in tokens, and in dollars only when OpenCode reports a cost in USD.
- **Cavvy's tools.** The agent gets the tools Claude Code and Codex get from Cavvy, on Cavvy's MCP server: the browser, the simulator, [the apps on your Mac](computer-use.md), delegation to other models, secrets, sign-ins, schedules, pull request watches, themes, your other sessions, your servers, and EnterWorktree and ExitWorktree (see [An agent working in another worktree](git.md#an-agent-working-in-another-worktree)). Cavvy checks each call by your rules and mode, as it checks its own. A call that only looks like one of these by name (a command called `cavvy_browser_navigate`) is checked as what it is.

### The agent's credentials

Cavvy never reads, copies or stores OpenCode's sign-in. It starts your installed `opencode` with the same environment as any child process, minus Cavvy's own provider keys, and doesn't offer it Cavvy's file system or terminal over ACP. `opencode auth login` and `opencode auth logout` are OpenCode's own.

### What isn't available

- Several accounts, or plan limits: OpenCode runs with its own default sign-in.
- Cavvy's hooks on the agent's own tool calls (they run on calls of Cavvy's tools).
- `/compact` (OpenCode keeps its own context, and Cavvy doesn't auto-compact it), importing OpenCode's sessions, and its usage logs.
- OpenCode's own slash commands, an ACP agent registry, and running another ACP command of your choice.
- One-off requests (titles, goal checks, summaries): set `smallModel` to another provider's model.

## Grok Build

### Setup

1. Install [Grok Build](https://x.ai/cli) (`curl -fsSL https://x.ai/cli/install.sh | bash`) and sign in there: `grok login`.
2. In Cavvy, `/login grok` (`cavvy auth add grok` from a shell, or **Use my Grok account** in the desktop app's Settings → Providers). Cavvy runs `grok models` to check that it's installed and signed in, then turns it on. If it says you're not signed in, run `grok login` and check again.
3. Pick a model in `/model`, like `grok:grok-4.7`. The list comes from `grok models`. The effort setting goes to Grok as its reasoning effort (`low`, `medium`, `high` or `xhigh`).

### How it works

- Each Cavvy session gets one `grok agent --no-leader stdio` process in the session's folder, kept between turns. Your next prompt continues the same Grok session (`session/resume`), also after a restart. If that session is gone, a new one starts with the conversation so far as context.
- **Modes.** Each of Cavvy's modes is one of Grok's own, and Grok starts in it (`--permission-mode`):

  | Cavvy mode | Grok |
  |---|---|
  | Manual | Its `default` mode: it asks before edits, commands, subagents and MCP tools. |
  | Accept edits | Its `acceptEdits` mode: edits go without asking. |
  | Plan | Its plan mode, in a process that asks. |
  | Auto | Its `auto` mode: Grok decides what runs. |
  | Bypass | Its `bypassPermissions` mode: it asks nothing. |

  Switching modes starts a new Grok process that resumes the same session, so the conversation is kept. That takes a few seconds. A looser mode takes effect from your next message, but Bypass asks nothing from when you pick it. A stricter one while it works stops the turn, and it goes on under the new mode. A sub-agent runs in the session's mode too. So does [a read-only one](sub-agents.md), except that in Accept edits it runs in Manual.
- **Permission prompts** are Grok's own: you see its question with **Allow once**, its lasting choice in its own words ("Don't ask again for bash commands") and **Deny**, and Cavvy's rules decide none of it, except on Cavvy's tools (below). A lasting choice is Grok's to keep and to apply. Your Grok settings and rules apply as they do in a terminal, and so do the Claude Code settings Grok reads. A Deny with a note sends the note to Grok, and it goes on with it. A Deny without one stops the turn. A subagent's question says which subagent asks, and a Deny there stops that subagent only.
- **Plans.** The plan Grok presents in Plan mode comes up as a plan to approve, as Claude Code's does: approve it and Grok goes on in the mode you picked (in a new process, unless that's Manual), say what should change and it presents the plan again, or keep planning and the turn stops.
- **Questions.** A question of Grok's comes up as a question to answer. Skip it and Grok goes on without an answer.
- **Cavvy's tools.** The agent gets the tools Claude Code and Codex get from Cavvy, on Cavvy's MCP server: the browser, the simulator, [the apps on your Mac](computer-use.md), delegation to other models, secrets, sign-ins, schedules, pull request watches, themes, your other sessions, your servers, and EnterWorktree and ExitWorktree (see [An agent working in another worktree](git.md#an-agent-working-in-another-worktree)). Grok's mode decides on them, as [Claude Code's and Codex's](subscriptions.md#cavvys-tools) do: in Auto what you asked for runs without a card, and in Manual the ones that act ask. Tools that only read run without asking. Your rules and hooks for these tools apply.

### Other details

- `esc` stops the turn (`session/cancel`). The process stays for the next one.
- **Steer** (a message you send while the turn runs) goes to Grok at once, as an interjection (`_x.ai/interject`). It leaves Cavvy's queue then, and shows in the transcript where it joined the turn. Grok adds it at its next step, after the tool running now, or with one more model call after the answer it's writing. The turn ends once, and its tokens cover it. If it reaches Grok just as the turn ends, Grok runs it as a prompt of its own: Cavvy keeps the turn open until that's done, and counts its tokens too. Text only (text files go as text): a message with an image waits for its own turn. `esc` stops the turn, and Grok drops an interjection it hadn't taken yet. Cavvy puts those back in the message box. Queued messages go on after the stop, one after the other, as in Grok's own app. It knows which they are from Grok's own record of the session (`updates.jsonl` under `GROK_HOME`, `~/.grok` by default), so `esc` can take up to a second longer while Grok finishes writing it. Even if the record ends early or has a damaged line, Cavvy keeps the evidence for messages Grok took. For other messages it uses what Grok did after they went. If Grok didn't confirm a message and the record is incomplete, Cavvy warns you and doesn't send a second copy. If the turn has to be ended before Grok answers the stop, Cavvy reads what the record says so far, and a message Grok records later may be sent twice.
- Usage is recorded in tokens only. Grok reports a cost in a unit it doesn't document, so no dollar cost is recorded.
- An image too small for Grok (under 512 pixels in all) is dropped, and the transcript says so.

### The agent's credentials

Cavvy never reads, copies or stores Grok's sign-in (`~/.grok/auth.json`). It starts your installed `grok` with the same environment as any child process, minus Cavvy's own provider keys, and doesn't offer it Cavvy's file system or terminal over ACP. Whether it's signed in comes from what `grok models` prints. `grok login` and `grok logout` are Grok's own.

### What isn't available

- Several accounts, or plan limits: Grok runs with its own default sign-in.
- Cavvy's permission rules and hooks on the agent's own tool calls (they run on calls of Cavvy's tools).
- A Grok without `--permission-mode`: run `grok update` if a turn fails with that option unknown. Tested with Grok 2.0.31.
- `/compact` (Grok keeps its own context, and Cavvy doesn't auto-compact it), forking its session (a fork starts its own with the conversation), importing Grok's sessions, and its usage logs.
- Grok's own slash commands, an ACP agent registry, and running another ACP command of your choice.
- One-off requests (titles, goal checks, summaries): set `smallModel` to another provider's model.
