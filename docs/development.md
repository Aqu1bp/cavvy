# Development

Working rules for agents (and people) are in [AGENTS.md](../AGENTS.md).

```bash
bun run typecheck
bun run gui:typecheck
bun run desktop:typecheck
bun run test:typecheck
bun run test ./test/foo.test.ts    # the test files for what you changed; CI runs the whole suite
```

## Layout

| Directory | Contents |
|---|---|
| `src/agent` | Loop, sessions, compaction, hooks, memory, sub-agents, schedules, sign-ins, secrets |
| `src/providers` | Wire formats, model catalog, pricing, accounts |
| `src/backends` | The agent CLIs you have installed, as backends: Claude Code, Codex, and OpenCode, Grok Build and Antigravity over ACP (`src/backends/acp`) |
| `src/permissions` | Rules, shell-command analysis, the auto-mode reviewer |
| `src/tools` | Built-in tools |
| `src/mcp` | MCP client, and the MCP server that offers Cavvy's own tools to the agent CLIs |
| `src/browser` | The browser the agent's tools and the Browser pane share: a headless Chrome for each project, or the desktop app's own pages |
| `src/simulator` | Xcode's iOS simulators, for the agent's tools and the Simulator pane |
| `src/computer` | The apps on the user's Mac, for the agent's tools, and the helper app that reads and uses them |
| `src/servers` | Cavvy on your servers: setting one up, connecting over SSH, syncing, and what runs there (`cavvy host`) |
| `src/themes` | Themes: the built-in ones, your own files, and the tools an agent makes one with |
| `src/plugins` | Plugins: installing them, marketplaces, and what an enabled one adds |
| `src/lsp` | Language servers, started on the first edit of a file one handles |
| `src/git` | Changes, diffs, commits, worktrees and publishing, for the review pane, the tools and the commands |
| `src/github` | Pull requests, issues and guides, read and acted on through `gh` |
| `src/config` | Settings, paths, folder trust |
| `src/auth` | API-key storage and detection |
| `src/keybindings` | `keybindings.json`, for the terminal and the GUI |
| `src/sdk` | The TypeScript SDK (`cavvy/sdk`), with examples in `examples/sdk` |
| `src/words` | How a conversation reads, for the window, the phone and the server's Find: Markdown, tool rows, cards, times, limits |
| `src/input` | What a person types or attaches: @-mentions of files, paths, images |
| `src/util` | Helpers the rest shares |
| `src/ui` | Terminal renderer, editor, markdown, dialogs |
| `src/commands` | The terminal's slash commands: the table in `index.ts`, a file for each subject |
| `src/server` | GUI server: protocol, request handlers, multi-session engine, WebSocket server (`cavvy gui` / `serve`) |
| `gui` | The GUI (SolidJS, Vite). `bun run gui:dev` (add `--demo` for the mock model) runs it with hot reload at http://localhost:5173 |
| `desktop-electron` | The desktop app (Electron): its window, the Browser pane's pages, packaging and benchmarks |
| `desktop` | The app's icons, and the Tauri shell it replaces |
| `scripts` | Mock model and demo project (`gui:demo`), benchmarks, release signing, CLI probes (`scripts/probes`), test sharding, sidecar build |
| `test` | The tests, their fixtures and helpers, the performance budgets |

## How it fits together

The core is what both apps are built on: every folder of `src` but `server`, `ui`, `commands`, `servers`, `sdk`, `link` and `words`. It takes nothing but types from what's above it, and the server nothing but types from the terminal. How a conversation reads (its Markdown, a call's row, a card, a time) is in `src/words`, which the window, the phone and the server's Find all use: words alone, no components or state. `test/layers.test.ts` checks all three.

A large class is one owner and its parts. Each part is a class in a file of its own, holds its own state, cleans up after itself, and names what it needs of its owner in its `…Host` type:

| Owner | Its parts |
|---|---|
| `src/agent/agent.ts`: a session's agent | `api-turn.ts` (a turn on an API model), `tool-calls.ts` (a call, from its input to its result), `agent-hooks.ts`, `context-use.ts` (how full it is, compaction), `backend-runner.ts` with `backend-messages.ts`, `backend-asks.ts`, `asked-notes.ts` and `backend-permissions.ts` (a turn an agent CLI runs), `sub-agents.ts`, `served-tools.ts`, `cli-tools.ts` (which of Cavvy's tools a CLI is given), `agent-setup.ts` (what both apps set one up with) |
| `src/agent/session.ts`: a session's file | `session-lines.ts` (the format), `session-lock.ts` (one writer), `session-checkpoint.ts`, `session-heads.ts` and `session-list.ts` (the lists), `session-threads.ts` |
| `src/agent/turn-snapshots.ts`: undo | `snapshot-capture.ts`, `snapshot-store.ts`, `snapshot-paths.ts`, `turn-span.ts`, `turn-record.ts` (what's saved of a turn), `turns-view.ts` (turns' changes as they're shown) |
| `src/server/engine.ts`: the server | `peer-hub.ts`, `plan-usage.ts`, `lending.ts`, `session-standing.ts`, `suggested-tasks.ts` |
| `src/server/runtime.ts`: an open session | `turn-stream.ts` (the agent's events, as blocks), `op-sender.ts` (what goes to the windows), `sending.ts` (steering and the queue), `session-model.ts`, `transcript.ts`, `turn-records.ts`, `agent-runs.ts`, `interactions.ts`, and the `session-*.ts` beside it |
| `src/backends/claude-turn.ts`: a run of Claude Code | `claude-steering.ts` (what it's sent, and what it has taken), `claude-output.ts`, `claude-background.ts` (its sub-agents and shells), `claude-goal.ts` |
| `src/ui/app.ts`: the terminal app | `transcript.ts`, `requests.ts`, `composer.ts`, `keyboard.ts`, `queue.ts`, `goals.ts`, `account-hold.ts` |

A window's request is a method in `src/server/protocol/methods.ts`. Its handler is in `src/server/rpc/`, in the file named for its subject, typed by the method and given parameters it still has to check: they come from outside, so `Wire` makes each one unknown until `args.ts` has read it.

## Adding features

Anything in the core (`src/agent`, `src/tools`, `src/providers`, `src/permissions`, `src/mcp`, `src/git`, `src/github`, and `src/backends`, `src/browser`, `src/simulator` and `src/computer`, which they use) reaches both apps by itself. Something you see or click needs a part in each: the terminal's in `src/ui` and `src/commands`, the GUI's in `src/server/runtime.ts` (which plays the role of `src/ui/app.ts`) and `gui/`. Keeping the logic in the core and the two front ends thin keeps them from drifting apart.

## Servers over a slow link

`bun scripts/slow-link-bench.ts` times what a window waits for on a server across a slow network: connecting, the sidebar listing its sessions, opening one, a large diff, and coming back after the connection drops, with the bytes each took. The server is the tests' pretend one (`test/helpers/fake-ssh.ts`), its link as slow as asked: `--rtt 300 --kbps 400` (the default) is a phone on 3G, `--rtt 600 --kbps 150` a bad one. Run it on two checkouts to compare them; `--json` keeps the numbers.

## Reviewing a test

- Which regression would this catch? Check whether an existing case can cover it with a stronger assertion.
- Does the test exercise the production path? Keep the expected result independent of the code that computes it.
- Would doing nothing or returning an empty result pass? Check the expected items, including how many. When order matters, check that both items exist before comparing positions.

When in doubt, try the regression in a disposable copy. Run the affected test file before and after changing one behavior, such as dropping a saved message. Check that the intended assertion fails. A setup error tells you nothing about coverage.

## CI

`.github/workflows/ci.yml` runs on every pull request that isn't a draft, every push to `main`, and each pull request merged into another branch: the typechecks, the GUI build, the performance budgets, and the test suite split across eight machines by `scripts/test-shard.ts` using each file's time from `test/timings.json`. When the computer use helper changed (`src/computer/helper.swift`), it's also compiled for both kinds of Mac, with the compiler a release uses. A new file counts as the median file until the timings are refreshed. To refresh them, download a recent `main` run's reports and rewrite the file:

```bash
gh run download <run-id> -p 'junit-*' -D /tmp/junit
bun scripts/test-shard.ts --timings /tmp/junit/*/*.xml
```

Branch protection requires the `ci` check, which passes only when every other job did.

## Model prices

A turn is priced from the first of these that has its model:

1. **The catalog the app ships**, `src/providers/price-catalog.data.ts`, generated from [models.dev](https://models.dev)'s public list. A person reads each change to it.
2. **models.dev itself**, for a model released since: when Usage or a model listing meets one the catalog doesn't have, the app downloads the public list (about 0.9 MB, at most once a day; an hour after a failure) and keeps it in `cache/prices.json`. Nothing about you or the model is sent. `CAVVY_PRICES_URL=` (empty) turns it off, and tests run that way.
3. **The model's family**: a new number of a known name (a GPT-6.4 Astra) costs what the last one did. A new name has no price until the list has it.

The last two are estimates, shown with "~". The catalog always wins for a model it has: the public list sometimes has a price before it applies.

```
bun run prices:update            # fetch and rewrite the catalog
bun run prices:update --check    # exit 1 if it would change
```

The **Model prices** workflow runs it every day and opens a pull request when something changed. Usage prices each turn at what its model cost then, so nothing is thrown away: a price that changes moves to `PRICES_BEFORE` with the day it ended, and a model the list drops keeps its last price. The day is the one the script saw the change on; when the maker gives another (a promotion's last day, a rise announced ahead), correct it before merging.

`anthropic-models.ts` still has what a Claude model accepts, and prices for the ones the list never had. A CLI's model is priced as its maker's, under the id the CLI gives it (`gemini-4-neon-high` is `gemini-4-neon`).
