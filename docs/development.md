# Development

Working rules for agents (and people) are in [AGENTS.md](../AGENTS.md).

```bash
bun run typecheck
bun run gui:typecheck
bun run desktop:typecheck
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
| `src/config` | Settings, paths, folder trust |
| `src/auth` | API-key storage and detection |
| `src/keybindings` | `keybindings.json`, for the terminal and the GUI |
| `src/sdk` | The TypeScript SDK (`cavvy/sdk`), with examples in `examples/sdk` |
| `src/util` | Helpers the rest shares |
| `src/ui` | Terminal renderer, editor, markdown, dialogs |
| `src/commands` | Slash commands |
| `src/server` | GUI server: protocol, multi-session engine, WebSocket server (`cavvy gui` / `serve`) |
| `gui` | The GUI (SolidJS, Vite). `bun run gui:dev` (add `--demo` for the mock model) runs it with hot reload at http://localhost:5173 |
| `mobile/core` | Phone views and connections, bundled with the same state and libraries as the desktop GUI |
| `mobile/app` | SwiftUI screens, JavaScriptCore bridge and native transport |
| `desktop-electron` | The desktop app (Electron): its window, the Browser pane's pages, packaging and benchmarks |
| `desktop` | The app's icons, and the Tauri shell it replaces |
| `scripts` | Mock model and demo project (`gui:demo`), benchmarks, release signing, CLI probes (`scripts/probes`), test sharding, sidecar build |
| `test` | The tests, their fixtures and helpers, the performance budgets |

## Adding features

Anything in the core (`src/agent`, `src/tools`, `src/providers`, `src/permissions`, `src/mcp`, and `src/backends`, `src/browser`, `src/simulator` and `src/computer`, which they use) reaches both apps by itself. Something you see or click needs a part in each: the terminal's in `src/ui` and `src/commands`, the GUI's in `src/server/runtime.ts` (which plays the role of `src/ui/app.ts`) and `gui/`. Keeping the logic in the core and the two front ends thin keeps them from drifting apart.

## Sharing desktop and phone performance work

Both clients run `gui/src/lib` and `gui/src/state`. Keep reusable algorithms, request scheduling and decisions about when to redo work there. Keep rendering and transport details in each client. For example, both Search views use `state/search.ts` to index titles while open, discard stale replies and prepare snippets. The phone supplies its delay and smaller first request. The palette supplies its keyboard selection behavior. The phone builds reject desktop components, JSX and CSS from `gui/src`. `test/mobile-parity.test.ts` builds both the core and the highlighter, then checks that deliberately importing a desktop view fails. Run `bun mobile/core/build.ts --check` to check both bundles locally.

For a new shared interaction, keep the decision and the inputs it depends on together. For example, `lib/plugins.ts` indexes plugin descriptions and category names once per catalog. The Mac lists matches in catalog order and keeps its category filters in place. The phone puts the largest matching section first. The catalog changes when the machine replies. Editing the search field only filters the current index.

Measure the affected interaction on both clients before and after each step. Keep the old builds and run them against the same server code, fixtures and network settings. For Search, run these commands on the base revision and keep the copies outside the checkout.

```bash
baseline=$(mktemp -d)
bun run gui:build
bun mobile/core/build.ts
cp -R gui/dist "$baseline/dist"
cp mobile/app/Script/core.js "$baseline/core.js"
```

After the change, rebuild the GUI. The benchmark builds the current phone core when no file is supplied.

```bash
bun run gui:build
bun --no-env-file scripts/search-bench.ts --dist "$baseline/dist" --core "$baseline/core.js"
bun --no-env-file scripts/search-bench.ts
```

The benchmark searches 300 active and 300 archived sessions on a local test server. The palette ranks active titles and the phone also ranks archived titles. It measures the first four keystrokes separately, then medians for repeated searches. It counts the visibility updates for one result opened at the end. Timing stops at the Chromium DOM or the view sent to Swift. Check [phone startup and recovery on a slow link](../mobile/app/README.md#checking-a-slow-connection) as well. Report native measurements separately when testing on Apple hardware.

For the session list, add `--rows` to both commands. Ten title changes arrive on the list socket. The benchmark reports the median of the last nine, ending at the updated row in the Mac DOM or the list emitted to Swift. The phone keeps its Lock Screen view open during the run.

For a permission prompt, add `--approval` to both commands. It injects a command into the test client, checks the warning, host and variable name and leaves the request unanswered. Chromium also verifies that an expanded edit and a long command stay scrolled when another request arrives or leaves. The timing includes waiting for the next frame and ends at the DOM update or the view emitted to Swift. It measures time to appear, not CPU cost.

For the model picker, add `--models 200 --runs 25` to both benchmark commands. Each sample selects and deselects a model with the menu open. The desktop check also exercises the Send button with zero, one and two selections.

The Native search workflow runs the base and proposed merge on the same runner for each client. The Mac job drives the packaged window and checks its DOM. The iPhone job runs XCUITest against release builds in an isolated Simulator with Reduce Motion enabled. It supplies a local test connection in a temporary bundle and checks the SwiftUI results and the jump into a conversation. Both jobs also exercise model selection, composer suggestions, the session list, work logs, permissions, branch and worktree choices, commit and publish drafts, project search, review comments, usage, provider settings and plugin discovery. The checks use scratch repositories and synthetic records for remote services. The publish checks stop at the preview, and the provider and plugin checks never save or install anything. The phone times each selection through the synchronous handoff of the updated views to Swift. Phone search timings include two callbacks on the main thread after the core emits a result. Neither timing includes the final paint. Use a physical device to evaluate real network handoffs and battery use.

To check steering, add `--steer` to both benchmark commands. After opening a hit, the test feeds the same 100 turns to each client. It times the callback that puts each thought on the running turn, skips three warmups and reports the mean of 20 updates. Frame waits and final drawing are outside that interval. The same fixture runs in the packaged Mac app and the iPhone Simulator. Check that the activity is named again after a tool on the earlier turn finishes.

To compare composer menus, run `bun --no-env-file scripts/completion-bench.ts "$baseline/dist" "$baseline/core.js"` and `bun --no-env-file scripts/completion-bench.ts`. Add `--legacy` to the first command if that build used the original phone action. Each trace types `@auth` at 35 or 90 ms per key and opens the command menu twice. The added 300 ms wait is on the server. The trace counts file and task requests, their unframed bytes, simultaneous file requests, time from the last key to its rows, total command requests including prefetches, and time to each command list. The rows are observed in the page and the phone core, with up to 10 ms of sampling delay for commands.

For Find within a conversation, use `bun --no-env-file scripts/find-bench.ts "$baseline/dist" "$baseline/core.js"`, then repeat without arguments. Each build searches 302 turns. One result is already on screen and the other is on an earlier page. Report milliseconds to the first result and to both, with and without a 300 ms delay on `session.find`. Sampling can add up to 5 ms on desktop or 10 ms on the phone. Keep these separate from the cross-session Search measurements.

## Servers over a slow link

`bun scripts/slow-link-bench.ts` times what a window waits for on a server across a slow network: connecting, the sidebar listing its sessions, opening one, a large diff, and coming back after the connection drops, with the bytes each took. The server is the tests' pretend one (`test/helpers/fake-ssh.ts`), its link as slow as asked: `--rtt 300 --kbps 400` (the default) is a phone on 3G, `--rtt 600 --kbps 150` a bad one. Run it on two checkouts to compare them; `--json` keeps the numbers.

## Reviewing a test

- Which regression would this catch? Check whether an existing case can cover it with a stronger assertion.
- Does the test exercise the production path? Keep the expected result independent of the code that computes it.
- Would doing nothing or returning an empty result pass? Check the expected items, including how many. When order matters, check that both items exist before comparing positions.

When in doubt, try the regression in a disposable copy. Run the affected test file before and after changing one behavior, such as dropping a saved message. Check that the intended assertion fails. A setup error tells you nothing about coverage.

## CI

The shard that measures memory runs `test/perf-size.test.ts` in a fresh Bun process. Otherwise Bun can free code from earlier tests between heap readings. Both processes report to the same job, and its artifact contains both JUnit files.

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
