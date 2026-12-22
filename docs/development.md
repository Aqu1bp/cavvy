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
| `desktop-electron` | The desktop app (Electron): its window, the Browser pane's pages, packaging and benchmarks |
| `desktop` | The app's icons, and the Tauri shell it replaces |
| `scripts` | Mock model and demo project (`gui:demo`), benchmarks, release signing, CLI probes (`scripts/probes`), test sharding, sidecar build |
| `test` | The tests, their fixtures and helpers, the performance budgets |

## Adding features

Anything in the core (`src/agent`, `src/tools`, `src/providers`, `src/permissions`, `src/mcp`, and `src/backends`, `src/browser`, `src/simulator` and `src/computer`, which they use) reaches both apps by itself. Something you see or click needs a part in each: the terminal's in `src/ui` and `src/commands`, the GUI's in `src/server/runtime.ts` (which plays the role of `src/ui/app.ts`) and `gui/`. Keeping the logic in the core and the two front ends thin keeps them from drifting apart.

## Servers over a slow link

`bun scripts/slow-link-bench.ts` times what a window waits for on a server across a slow network: connecting, the sidebar listing its sessions, opening one, a large diff, and coming back after the connection drops, with the bytes each took. The server is the tests' pretend one (`test/helpers/fake-ssh.ts`), its link as slow as asked: `--rtt 300 --kbps 400` (the default) is a phone on 3G, `--rtt 600 --kbps 150` a bad one. Run it on two checkouts to compare them; `--json` keeps the numbers.

## CI

`.github/workflows/ci.yml` runs on every pull request that isn't a draft, every push to `main`, and each pull request merged into another branch: the typechecks, the GUI build, the performance budgets, and the test suite split across eight machines by `scripts/test-shard.ts` using each file's time from `test/timings.json`. When the computer use helper changed (`src/computer/helper.swift`), it's also compiled for both kinds of Mac, with the compiler a release uses. A new file counts as the median file until the timings are refreshed. To refresh them, download a recent `main` run's reports and rewrite the file:

```bash
gh run download <run-id> -p 'junit-*' -D /tmp/junit
bun scripts/test-shard.ts --timings /tmp/junit/*/*.xml
```

Branch protection requires the `ci` check, which passes only when every other job did.

## Model prices

Prices come from two places. The hand-kept tables (`src/providers/anthropic-models.ts`, `openai-responses.ts`, `fast-mode.ts`) hold what no price list says: fast mode, older models' long-prompt rates. Everything else is `src/providers/price-catalog.data.ts`, generated from [models.dev](https://models.dev)'s public list:

```
bun run prices:update            # fetch and rewrite the catalog
bun run prices:update --check    # exit 1 if it would change
```

The **Model prices** workflow runs it every Monday and opens a pull request when something changed; run it yourself when a new model shows up without a price in between. The app reads the file it ships with and never fetches prices itself. A table's price wins over the catalog's. A CLI's model is priced as its maker's, under the id the CLI gives it (`gemini-4-neon-high` is `gemini-4-neon`).
