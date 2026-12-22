<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="design/logo/cavvy-lockup-on-dark.svg">
    <img alt="Cavvy" src="design/logo/cavvy-lockup.svg" width="240">
  </picture>
</p>

<p align="center">A coding agent for your terminal and desktop that works with any model provider.</p>

<p align="center">
  <a href="https://github.com/Aqu1bp/cavvy/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/Aqu1bp/cavvy/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
</p>

Cavvy reads, edits and runs code in your project, asks before doing anything risky, and keeps your API keys out of everything it writes. Use it in the terminal, in its desktop app, or in your browser: a session started in one continues in the others.

## Highlights

- **Any model.** Anthropic, OpenAI, Gemini and Vertex AI, OpenRouter, Groq, DeepSeek, xAI, Mistral, Together, Fireworks and Cerebras; local models through Ollama and LM Studio; and any OpenAI-compatible endpoint. One searchable list, with context sizes and prices.
- **Your Claude or ChatGPT plan.** Cavvy runs your own Claude Code or Codex, signed in by you, so a subscription works without an API key. Several accounts per CLI, switched between responses.
- **Asks before it acts.** Five permission modes, from asking before every edit to an auto mode where workspace edits go through, shell commands run in a sandbox (on macOS), and a reviewer model checks the rest.
- **A desktop app.** Several sessions at once, approvals with diff previews, a review pane where you commit, push and open pull requests, worktrees, a terminal panel, a browser the agent can drive, and on a Mac with Xcode, iOS simulators it can drive too.
- **Other models as sub-agents.** Hand a task to another provider's model: a second opinion, a review, a cheaper research run.
- **Works with what you already use.** MCP servers, Claude Code plugins and marketplaces, hooks in Claude Code's format, and `CLAUDE.md` and `AGENTS.md` memory files.
- **Keys stay secret.** They're kept in the OS keychain (or an owner-only file where there's none), sent only to the endpoint they're for, and redacted from tool output, transcripts and logs.

## Install

### The desktop app (macOS)

Download the `.dmg` for your Mac from the [latest release](https://github.com/Aqu1bp/cavvy/releases/latest): `Cavvy-<version>-arm64.dmg` for Apple silicon, `Cavvy-<version>-x64.dmg` for Intel. Open it and drag Cavvy to Applications. It needs macOS 13 or later.

The first time you open it, macOS says "Cavvy Not Opened", as Cavvy isn't signed by an Apple developer account. Click **Done**, then in **System Settings → Privacy & Security** click **Open Anyway**, enter your password and click **Open**. You only do this once. [The desktop app](docs/desktop.md#downloading-it) says why.

From then on, Cavvy updates itself: when a new release is out, a download icon shows beside Settings. Click it to install the update and restart. [How it checks updates](docs/app-updates.md).

### Windows

Install [Git for Windows](https://gitforwindows.org/) with Git Bash, [Bun](https://bun.sh) 1.4.4 and [Node.js](https://nodejs.org/) 24. In PowerShell, from the checkout, run

```powershell
bun install
bun install --cwd gui
bun run desktop:build
.\desktop-electron\out\Cavvy-win32-x64\Cavvy.exe
```

Keep the whole output folder together. The terminal app is `resources\cavvy.exe` inside it. You can also run `bun run start` from the checkout. Git Bash runs shell commands and the embedded terminal. Windows builds are unsigned and update by rebuilding after pulling changes. Close the app before rebuilding.

### From source

Cavvy needs [Bun](https://bun.sh) (it's tested on 1.4.4) and Git, and a model to talk to: an API key, a local model, or Claude Code or Codex signed in to your plan. The terminal app and browser GUI run on Windows, macOS and Linux. The desktop app builds on Windows and macOS 13 or later.

```bash
git clone https://github.com/Aqu1bp/cavvy.git
cd cavvy
bun install
bun link                     # puts `cavvy` on your PATH (or add bin/ to it)
```

`bun run build` makes a standalone binary instead, in `dist/cavvy`.

The GUI has dependencies of its own. Build it once, and again after pulling GUI changes:

```bash
bun install --cwd gui && bun run gui:build
```

To try it without any keys, `bun run gui:demo` serves it with a mock model and a demo project.

On macOS, the desktop app builds from the same checkout too. It installs into `/Applications` (or `~/Applications` if that isn't writable), and from then on updates itself from `main`, so keep the checkout:

```bash
bun run desktop:install
```

## Quick start

```bash
cavvy                                    # start in the current project
cavvy -p "explain src/agent/agent.ts"    # one-shot, for scripts
cavvy gui                                # the GUI in your browser
```

In the terminal app, `/login` adds an API key (or `/login claude-code`, `/login codex` for your plan), `/model` picks a model, and `shift+tab` cycles the permission mode. In the desktop app, Settings → Providers adds keys and turns on Claude Code or Codex.

## Documentation

| Page | What's in it |
|---|---|
| [Providers and models](docs/providers.md) | API keys, Vertex AI, the model list, fast mode, and how keys are kept safe |
| [Claude and ChatGPT subscriptions](docs/subscriptions.md) | Running your own Claude Code or Codex, several accounts, continuing a CLI session |
| [Other coding agents (ACP)](docs/acp-agents.md) | Running your own OpenCode or Grok Build, and how their permissions work |
| [Antigravity](docs/antigravity.md) | Running your own Antigravity CLI with your plan, and how Cavvy's permission gate works |
| [Permissions](docs/permissions.md) | Permission modes, auto mode's sandbox and reviewer, rules |
| [The terminal app](docs/terminal.md) | Shortcuts, commands, rewinding and forking, the status line, notifications |
| [Desktop app and GUI](docs/desktop.md) | Building, installing and updating, using it, the terminal panel, project scripts, security |
| [Changes, worktrees and comparing models](docs/git.md) | The review pane, committing and pushing, pull requests, worktrees, one task on several models |
| [Browser](docs/browser.md) | The browser tools and the Browser pane |
| [Themes](docs/themes.md) | Colours and animated scenes for the window, made by agents |
| [Simulator](docs/simulator.md) | iOS simulators the agent drives, and the Simulator pane |
| [Sub-agents on other models](docs/sub-agents.md) | Delegating a task to another provider's model |
| [Other sessions](docs/other-sessions.md) | The agent listing, reading, messaging and starting your other sessions |
| [Suggested tasks](docs/suggested-tasks.md) | Cards an agent raises for unrelated problems it comes across, to start as new sessions |
| [Servers](docs/servers.md) | Running Cavvy on a machine you reach with SSH, and working there from this one |
| [Asking for secrets](docs/secrets.md) | Tokens the agent asks you for, kept out of its sight |
| [Project files](docs/project-files.md) | `CAVVY.md` and other memory files, settings files, trust |
| [MCP](docs/mcp.md) · [Plugins](docs/plugins.md) · [Hooks](docs/hooks.md) | Extending it |
| [Diagnostics after edits](docs/lsp.md) | Language servers checking each edit |
| [Headless runs and the SDK](docs/headless.md) | `cavvy -p` in scripts and CI, and the TypeScript SDK |
| [The problems log](docs/problems.md) | What Cavvy records of its own failures, on your machine only, and `cavvy problems` to read it |
| [Development](docs/development.md) | Building, testing, and how the code is laid out |

## Contributing

Issues and pull requests are welcome. [Development](docs/development.md) covers building and testing, and [AGENTS.md](AGENTS.md) has the working rules for branches, tests and CI. Please report security problems privately, as [SECURITY.md](SECURITY.md) explains.

## License

MIT, see [LICENSE](LICENSE). Third-party material and its licenses are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
