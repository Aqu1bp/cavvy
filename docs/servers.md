# Servers

Cavvy can run on another machine and be used from this one: a VPS, a build box, a Mac mini, anything running Linux or macOS that you reach with `ssh`. The sessions, the agent CLIs, the files and the commands are all on the server, and they keep going when your laptop sleeps or the connection drops.

```bash
cavvy servers add box me@box.example     # connect, put Cavvy there, start it
cavvy --server box                       # the terminal app, running on the server
cavvy --server box:~/code/app -c         # in a folder there; the rest of the line is passed on
cavvy gui --server box                   # the server's GUI, in your browser
```

`--port` and `--identity <file>` say how to connect when that isn't in your SSH config. Everything else in `~/.ssh/config` applies (a `Host` alias, `ProxyJump`, your agent): Cavvy runs the system's `ssh`.

A server needs Linux on x64 or arm64 with glibc (so not Alpine), or a Mac with Apple silicon ([a Mac as a server](#a-mac-as-a-server)); about 400 MB of disk; and nothing installed beforehand. Your login shell there has to be sh, bash, zsh, dash or ksh (not csh or tcsh). Only put credentials on a server that you'd accept an agent using: agents there run as the user you signed in as, so they can read what that user can.

## Adding a server

`cavvy servers add` connects, checks the machine can run Cavvy, copies this machine's build of Cavvy to it, and starts it. Then it says what the server is missing for agents to use: an agent CLI (Claude Code, Codex), `git`, the GitHub CLI, a Chrome for the Browser tool. Install those on the server as you would anywhere, for example from `cavvy --server box` or a plain `ssh`.

A CLI that's installed there and not signed in is offered at once: `Sign in to Claude Code on box?`. Its own sign-in then runs on the server, in your terminal: it shows a link to open in a browser on this machine, and Cavvy sees nothing of what you type to it. Once it's signed in, it's turned on in the Cavvy there, so its models are offered. To do it later, or again: `cavvy servers login box` (every CLI that needs it), or `cavvy servers login box codex`. Signing in on this machine doesn't sign a server in: each machine has its own.

API keys for the server are added there too (`cavvy --server box auth add`, or Settings in its GUI) and are kept in a file only your user there can read.

When it's added you're asked `Keep box in sync with this machine?` (`Sync box with this Mac?` in the desktop app; `--sync` or `--no-sync` to answer ahead; afterwards the sync button beside it in the Machines menu, or `cavvy servers sync box --on` / `--off`). With sync on, while the desktop app is open and connected to it (or whenever you run `cavvy servers sync [name]`), the server is kept level with this machine:

- **Files:** skills (`~/.cavvy/skills`, `~/.claude/skills`, `~/.codex/skills`, `~/.agents/skills`), commands (`~/.cavvy/commands`, `~/.claude/commands`), custom agents (`~/.cavvy/agents`, `~/.claude/agents`, `~/.cavvy/agent-memory`), user memory and rules (`~/.cavvy/CAVVY.md`, `~/.claude/CLAUDE.md`, `~/.claude/rules`, `~/.codex/AGENTS.md`, `~/.codex/AGENTS.override.md`), themes (`~/.cavvy/themes`), and keybindings (`~/.cavvy/keybindings.json`). Up to 3,000 files and 20 MB a sync, no file over 1 MB: past that, the smallest skills, agents and files go first, and the biggest skill gets what room is left, so part of it may be missing on the server.
- **Settings, plugins and providers:** portable Cavvy settings, plain permission rules and portable MCP servers, remote plugin marketplaces and user-scoped plugins, non-local custom API providers, Vertex metadata, which agent CLIs and Cavvy-managed named accounts you use, each CLI's environment variables, and its named copies (Claude Code · OpenRouter: their name, models and variables; their path and arguments are each machine's).
- **API keys and secrets:** your Cavvy API keys, search keys, remote MCP server secrets (`env`/`headers`) and the CLIs' secret variables. On the server they're in a file under `~/.cavvy` that your user there can read, and sessions there run in Bypass, so an agent there can read them too.
- **Agent CLIs:** one you use here that the server lacks is installed there with its own installer (Claude Code, Codex, OpenCode, Grok Build, Antigravity), in the background. A failed install isn't tried again until the server's Cavvy restarts (an update does that): meanwhile Settings → Providers shows **Install** for it, which runs the installer in a terminal you can watch. Signing it in is still yours: **Sign in** in the same place. That table has a column for each machine, and it's the same in a window on this machine or on a server; a sign-in on this machine or another server, started in a window on a server, runs in a terminal on this machine.

Turning sync off takes the keys and secrets sync put there off the server (a key you changed on the server stays) and leaves the rest as it is. A server that can't be reached keeps them until it's next reached. Removing a server takes them off first when it's reachable. Sessions there that used one of those keys say `No API key for …` on their next request.

Two of your computers can sync the same server. It keeps what both send: each computer's skills, settings and keys are there, and nothing on a computer changes, since sync only goes to the server. When both have the same thing (a skill, a setting, a key for one provider, one CLI's variables, which go together) in different versions, the server has the most recent change: a computer sends something again only once it changed there, so the other one doesn't put its own back. A computer that starts syncing adds what the server lacks and leaves what the other sent. Something goes from the server once neither computer has it. Removing the server from a computer lets go of what only that computer sent: the next sync from the other takes its settings and keys off (its files stay, as files always do).

A server you haven't answered for (one added before sync could be turned on) gets your skills and commands, as servers always did, and nothing else.

What a server has of its own (or a synced file or setting you changed there) is left as it is; machine-local settings (`permissions.defaultMode`, `sandbox`, `browser`, `simulator`, `computerUse`, `editor`, `hooks`, `statusLine`, `env`) stay local to each machine. So does what couldn't work on a server: an MCP server that runs a program from this machine (`node server.js`) or sits at a local address, and a model server on this machine. A file named like a key, or with a key of a known format in it, never syncs.

**CLI subscription sign-ins never sync:** Cavvy never reads, copies or sends Claude Code's, Codex's or other CLIs' own sign-in credentials, nor a CLI variable that signs it in (`CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, or one holding a sign-in token). Sync mirrors your enabled CLIs and managed named account layout, and each server keeps its own independent login (`cavvy servers login <name> [cli] [--account <id>]`, or Settings → Providers on the server).

Never copied: keys and sign-ins, hooks and the status line (they're commands, and would run there), and the permission mode. Permission rules and MCP servers can have a key written into them anywhere (an address's path, an option's value), so they go only when every word in them reads as a name: a rule of plain words with no options in it (`Bash(npm run lint:*)`), and an MCP server that's just a package to run (`npx -y @scope/server`) or a public address with a plain path. A long run of letters and digits, or groups of them, reads as a key and stays. A password that's an ordinary word can't be told from a command's own words, so look through your rules for one before you copy. The rest stay, and Cavvy says how many; add those on the server yourself (`cavvy --server box mcp add …`). A memory, skill or command file is left out when it's named like a key file or has a key of a known format in it.

What can go wrong, and what you see:

| | |
|---|---|
| The server doesn't answer | `Can't reach <host>.`, with ssh's own line. Nothing is added. |
| It refuses your key | `<host> refused this key.` |
| Your key needs its passphrase, and no agent holds it | `This key needs its passphrase. Add it to ssh-agent, then retry.`, with the `ssh-add` command. Cavvy never asks for a passphrase or a password. |
| First connection | Its key's fingerprint, and `Trust <host>?`. Only the key you were shown is saved: to your `known_hosts`, or to Cavvy's own list when your SSH config keeps no keys for that host. Without a terminal to ask at, nothing is trusted. |
| Its key changed | `<host>'s identity changed.`, with the `ssh-keygen -R` command that removes the old one. Cavvy never accepts a changed key itself. |
| It can't run Cavvy | `Cavvy can't run on <host>:` and why (not Linux or macOS, the processor, an Intel Mac, musl, no room). |
| The copy arrived changed, or doesn't start there | It says so, and nothing is installed. |

## A Mac as a server

A Mac is added like any other server, and is the one kind that can do iOS and Mac work by itself: Xcode builds, and its own Simulator, with nobody at it.

```bash
cavvy servers add mini me@mini.example
```

What it needs:

- **Apple silicon.** An Intel Mac is refused.
- **Remote Login** turned on (System Settings → General → Sharing), so `ssh` reaches it.
- **Xcode, opened once at the Mac's screen**, for iOS and Mac work. Cavvy doesn't install Xcode. macOS asks at the screen whether a newly installed Xcode may run, and Xcode installs the rest of itself there; until then its tools don't run over SSH. `cavvy servers check` says which of these is missing:

  | | |
  |---|---|
  | `Xcode isn't installed there` | Install it on the Mac (the App Store, or Apple's developer downloads). |
  | `Xcode there hasn't been opened yet` | Open it once at the Mac's screen (or over Screen Sharing) and let it finish. |
  | `No iOS simulator there` | On the Mac: `xcodebuild -downloadPlatform iOS`. It needs no Apple Account. |

- **An administrator, once, for starting at boot.** See [keeping it running](#keeping-it-running-and-updating).

A session on a Mac server has the simulator tools, and they use that Mac's own simulators (not your Mac's): the session's Simulator tab shows the device there. Agent CLIs sign in there as on any server (`cavvy servers login mini`); the Mac's keychain isn't used.

While a session there is working, Cavvy keeps the Mac from going to sleep for being idle, so a Mac mini on its default settings doesn't stop a build part way. Once nothing is working it sleeps as it's set to, and a sleeping Mac can't be reached: if you want it there whenever you connect, turn sleep off in its settings.

## Having an agent set one up

You can ask an agent, in the desktop app or the terminal app on your own machine: "add a VPS from AWS for me", "set me up a small server on Hetzner", "add my box at dev@box.example", "delete aws-mumbai". The agent does what differs by provider, with the provider's own CLI. Cavvy does what an agent shouldn't hold: the SSH key, the server's identity, and your yes.

Creating one goes like this:

1. **The provider's sign-in.** If its CLI is signed out, you get the [sign-in card](sign-in.md).
2. **The price.** `Create a server for $12/month?`, with its name, where it runs, its size and its system. **Create** goes ahead, **Change…** lets you say what you'd rather have, **Cancel** creates nothing. This is asked in every permission mode, Bypass included: no mode, rule or reviewer answers it for you.
3. **The server is created and added.** There's no key to pick and no `Trust this host?`: Cavvy made a key for it and gave the server its identity before it started, so it knows the server's fingerprint in advance. The steps show in the conversation.
   While this runs the session's status line says which step it's at: `Waiting for aws-mumbai to start`, `Copying Cavvy to aws-mumbai`, `Installing Codex and Claude Code on aws-mumbai`. A machine needs about 1 GB of memory for Cavvy and an agent CLI; agents are told to pick at least that, the start-up script adds swap on a smaller one, and the agent says so if it's short.
4. **Its sign-ins.** `Sign in on aws-mumbai?` lists Claude Code, Codex and GitHub: what's signed in says as whom, the rest have **Sign in**. **Later** leaves them; the server is added either way.

The server is then in your list like any other, with what it costs beside it (`cavvy servers` shows it too).

- **A server you already have** is added the same way, without steps 1 and 2. Cavvy connects with its own connection, which reads your SSH config and keys; an agent's shell often can't. If this machine hasn't seen the server's key, you're shown it: **Trust** or **Cancel**. In a mode that asks, you're asked before it's added.
- **Deleting one** an agent created: `Delete aws-mumbai?` shows where it is, what it costs and the commands that will run. On **Delete**, Cavvy runs them, and then forgets the server and its keys. If the provider's CLI is signed out you're asked to sign in, and it goes on. If a command fails, the server stays in your list and the agent says what the provider answered. This too is asked in every mode.
- **Removing one from the list yourself** (the bin, or `cavvy servers remove`) only forgets it here, as for any server. A rented machine keeps running and costing: Cavvy says so, and `cavvy servers remove` prints the commands that delete it.

What Cavvy does on the new machine, through the start-up script it hands the provider (cloud-init's user data):

- installs the key Cavvy signs in with, for the image's own login user (`ubuntu`, `admin`, `ec2-user`; `root` where there's none), and the server's SSH identity;
- turns password logins off;
- installs `git`, the GitHub CLI, Node with Codex, and Claude Code. If one of those fails, the server is still added, and Cavvy says what's missing.

The key stays in `~/.cavvy/server-keys` on your machine, guarded like Cavvy's other credentials: agents' file tools are refused there in every mode, a shell command that names it asks first (not in Bypass, where nothing asks), and Auto mode's sandbox can't read or list it. The start-up script holds the server's private host key, so it's deleted once the server is added; one whose server was never added goes six hours after it was made (or the next time a server is prepared, if Cavvy was closed meanwhile), and its key stays, for a machine that was created all the same. The teardown commands are recorded when the server is added and are plain words for the provider's own CLI (`aws`, `gcloud`, `az`, `doctl`, `hcloud`, …, or one you wrote a [sign-in](sign-in.md#your-own) for, with its `status` command): no shell reads them, and each has one shape: the CLI, the kind of thing (`compute instances`, `server`, `ssh-key`, `firewall`, …), a deleting verb (`delete`, `terminate`, `release`, `destroy`, `remove`), then its name and options (`gcloud compute instances delete box --zone z`, `aws lightsail delete-instance --instance-name box`). For `aws`, whose commands are `aws <service> <operation>`, the service is `lightsail` or `ec2` and the operation deletes one of the same kinds: a database, a bucket or a user isn't part of a server. A command that's stopped, or runs past ten minutes, is ended together with anything it started. No word may be a path or a link (`/…`, `~`, `file://…`, `https://…`, `@file`, `--cli-input-json`), they're never GitHub's CLI or an agent CLI, and they run in an empty folder. They're checked again when they run. An agent that's interrupted while adding a machine it created, or whose add fails, says the machine still costs money.

An agent on a server can't do any of this: servers are set up from your own machine.

## Working there

`cavvy --server <name>[:<folder>]` runs the terminal app on the server over SSH, in that folder (your home there without one). Everything after it goes to that Cavvy: `-c`, `-r <id>`, `-p "…"`, `auth add`. If the connection drops, that terminal app ends with it, and Cavvy says `Connection to <name> lost.` and how to continue the session (`-c`); the session is saved as it goes. A server can take a long while to notice a connection that went without a word (a laptop closing), and the terminal app there runs on meanwhile: the next `cavvy --server` to that server from this machine ends it first, so the session can be continued.

`cavvy gui --server <name>` opens the server's GUI in your browser through an SSH tunnel, and stays running to keep the tunnel up. Ctrl+C disconnects and signs the page out; work on the server keeps running, and connecting again shows it where it is, with any question it's waiting on. If the connection drops, the tunnel comes back by itself (`Connection to <name> lost. Reconnecting…`), at the same address, and prints a new sign-in link in case the page asks for one. A failure that needs you (your key refused, the server's key changed) is said once and not retried.

A `LocalForward` in your SSH config for that host is opened along with Cavvy's own tunnel; if its port is taken, the connection fails.

## When Wi-Fi blocks SSH

Desktop and terminal connections use SSH directly by default. To give one server a second route, update Cavvy there and enable **SSH relay** in the Machines menu while direct SSH works. You can also run `cavvy servers relay box --on`. Cavvy checks that it can reach the server's SSH greeting through the new route before saving it.

On the next connection, direct SSH gets a 250 ms head start. If its greeting hasn't arrived, Cavvy also tries [iroh](https://iroh.computer). It starts that attempt immediately if the direct connection fails. Only the first route to return an SSH greeting gets the login. OpenSSH checks the server's key and your login as usual. A changed host key or a refused login ends the attempt. A network that blocks both routes can still prevent a connection.

Things to check before enabling it

- The relay service can see the addresses of the computers using it. The connection is encrypted between the two endpoints. Iroh uses public relays by default and can switch to a direct path when one opens up. Setup itself contacts the relay.
- The server's SSH daemon must accept connections on loopback. Relayed logins appear local to it. Check any `Match Address` rules, `from=` restrictions or rate limits that depend on the client's IP address. A computer holding the relay credential can reach that SSH port from outside the server's usual network.
- Cavvy leaves SSH in charge of a configured proxy, jump host, bind address or interface, explicit address family, hostname canonicalization or host IP checks. These settings rule out the relay.

Use the same button or `cavvy servers relay box --off` to turn it off. Removing the server also removes its relay setting. Undoing a server removal leaves the relay off. If the server can't confirm removal, Cavvy warns you and discards the local credential. A grant expires 30 days after setup or its last renewal over SSH. A later direct login without that credential doesn't renew it. To replace an expired grant, turn the relay on again over direct SSH.

The relay listener runs separately so that SSH can still start or update a stopped Cavvy server. Turn the relay off before stopping the server if you also want to close this route. The relay credential only reaches SSH. It cannot sign in to Cavvy, and it is independent of [phone pairing](mobile.md).

### In the desktop app

Under a new session's composer, the machine it will run on (**This Mac ▾**) lists your machines: this one and each server. **Add server…** asks for a name, an address (`user@host`, or `user@host:2222` when SSH isn't on port 22) and, if ssh wouldn't find it by itself, a key file; it then does what `cavvy servers add` does: shows the server's key when this machine hasn't seen it, puts Cavvy there, asks whether to keep it in sync with this machine, and says what the server lacks.

The sidebar is one list of every machine's sessions. One on a server says which under its title (`box · my-app`); one on this machine doesn't. A click opens any of them. What a row offers (rename, regenerate title, pin, settle, snooze, never auto-settle, archive, delete, and Undo) works whichever machine the session is on. Grouped by project, a folder on a server is its own project, named with the server. Archiving a session that works in a worktree from another machine's window keeps the worktree and says so; a window on its own machine asks whether to remove it.

A new session starts on the machine named first in the strip under its composer (**This Mac**, or a server's name): pick another there. The model you had picked goes with you, with its effort and fast mode, when the other machine has that model and can run it that way (they become its defaults, as a pick made there would); otherwise that machine's own show. The permission mode is always the machine's own. Starting a session on a server takes the window to that server: while it's there, the folders, models and settings the window shows are that server's. Settings in a window that's on a server is titled **Settings on <name>**.

A click on a server's session in the sidebar opens it in the window you're in, which stays where it is: going back and forth is as quick as between this machine's own sessions. That session's model menu lists the server's models, and @ finds the server's files. Its files open in the Files tab: your editor can't reach them. Resting the pointer on its row connects to the server ahead of the click.

- Search (⌘K) in a window on this machine finds text in its sessions and in those of the servers it's connected to; a hit on a server says which. A server that's slow to answer doesn't hold the rest back: its hits follow. A window on a server finds the same, while this machine's Cavvy is reached; otherwise that server's sessions.
- Recently deleted lists that machine's too.
- A server that can't be reached, was stopped, or needs your word says so at the foot of the sidebar; its sessions stay listed, none shown as working.

To list a server's sessions this machine stays connected to it, as a window on it would: a Cavvy there that isn't running (the server rebooted) is started, one you stopped is left stopped, and nothing is installed or updated. When a session on a machine other than the open one's finishes or needs you, the notification names the machine first (`box: Fix the login test`), and a click on it opens that session.

What a window on a server doesn't have: the Finder (choosing a folder uses Cavvy's own list of the server's folders; Reveal isn't offered). The Browser pane uses your Mac's own desktop browser while the desktop app is connected ([below](#your-macs-browser-from-a-server)), and falls back to a Chrome on the server when the app isn't connected.

On a slow link (a phone's, say) a server's session works as on a fast one, only slower: the diff reader shows the first files while the rest come as you scroll to them, and images in the transcript come as small previews until you open one. A connection that's busy isn't taken for one that's gone.

If the connection drops, the window keeps what it shows and says why beside `Reconnecting…`; it comes back by itself. A message you send while it's down stays in the box. When getting back needs you, the window asks: the server's key is one this machine hasn't seen (**Trust**), the Cavvy there is another version (**Update**, which asks first if that would stop work there), or Cavvy there was stopped on purpose (**Start**: a window never starts it again by itself). The same goes for a server's session opened in a window on another machine: it shows `Reconnecting…` while its server can't be reached, and comes back by itself; when the server needs your word first, the banner says why and offers to go to that server, where it's asked. Opening one while its server can't be reached says why, and a click tries again. Its Browser and Simulator panes work both in a window on that server and in a window on This Mac.

Removing a server (the bin beside it, from a window that isn't on it) forgets it here at once and then signs this machine out there; Cavvy and the sessions on the server stay. **Undo** puts it back.

Sessions on a server are its own: its folders, its `~/.cavvy`, its settings and memory. The GUI's server there is the same one the desktop app runs locally, so sub-agents, other sessions, schedules, pull request watching and worktrees work as they do here, with the server's tools and sign-ins. Sessions there can also reach your Mac's sessions, and yours theirs ([other machines](other-sessions.md#on-your-other-machines)).

## Your Mac's Simulator, from a server

A Linux server has no iOS simulators (a Mac server uses [its own](#a-mac-as-a-server)). Your Mac has, and while the desktop app is open it lends them to the servers it's connected to: a session there then has the simulator tools (`SimulatorControl`, `SimulatorSnapshot`, `SimulatorAct`, `SimulatorScreenshot`), and each call runs on your Mac. That's for sessions opened from the desktop app or `cavvy gui --server`; one run in a terminal with `cavvy --server box` doesn't have them.

It all shows in the session on the server: its side panel has the Simulator tab, with the device on your Mac that you can watch and use by hand.

A call is asked about once, in that session, under the stricter of its own permission mode and your Mac's default mode (Plan on your Mac counts as Manual): Bypass is for what runs on the server. With your Mac in Auto, a session there in Bypass or Auto goes through its Auto check; in Manual, starting or acting on a device asks first in its chat. (A Claude Code or Codex session in Auto has its own CLI's reviewer judge them; in Bypass its Simulator calls run.) Your Mac doesn't ask again. What it still keeps:

- Its deny rules apply, and `open_url` won't open a `file:` address there for a server.
- A server running an older Cavvy can't use it until it's updated: **Update** in the app, or `cavvy servers update <name>` from the same Cavvy the app runs (a `cavvy` in your terminal that's an older checkout puts its own, older build there).
- One server gets at most four calls at once on your Mac and a limited number a minute; past that a call is told to wait.

A screenshot comes back to the server and is kept there, so the chat on the server shows it.

- It needs the desktop app open on a Mac with Xcode, the Simulator turned on in its settings, and a model set up there.
- With the app closed, sessions on the server don't have the tools. One that calls them just as the app goes is told your Mac went away.
- To put an app on a device, the `.app` has to be on your Mac: a Linux server can't build one for iOS.

## Your Mac's Browser, from a server

While the desktop app is open on your Mac and connected to a server (Linux or Mac), it lends the app's own Chromium browser to sessions on that server. When a session on the server has no tabs open in the server's own Chrome, its Browser tools (`BrowserNavigate`, `BrowserSnapshot`, `BrowserAct`, `BrowserScreenshot`, `BrowserEval`, `BrowserLogs`) and its Browser pane run the real page directly in the desktop app on your Mac — no streamed frames, with local scrolling, selection, copy, IME, tab strip and floating view, in windows on the server and in windows on This Mac alike.

- **Network and profile.** Every request from a lent page goes over an SSH SOCKS5 forward to that server, so `http://localhost:<port>` and `http://127.0.0.1:<port>` reach the server's dev server and external sites see the server's network. Plain `http` goes there through a proxy in the app that sends a page's requests at once, on one connection, so a dev server's hundreds of module files don't wait on each other (Chromium opens at most 6 connections to a site). If the forward drops, loads fail closed until it reconnects automatically; pages never fall back to your Mac's network. Two things a page can ask for are looked up by name on your Mac, though they still connect through the server: a DNS-prefetch hint (`<link rel=dns-prefetch>`) and a WebRTC relay (TURN) server given by name. Chromium does those lookups itself, and Electron can't send them elsewhere for one profile. Cookies and storage are kept between runs in a browser profile of that server's own, isolated from local projects and other servers; a different server added later under the same name starts with an empty one.
- **Permissions and safety.** A call is asked about once, in the server session's chat, under the stricter of that session's permission mode and your Mac's default mode (Plan on your Mac counts as Manual). Your Mac's own deny rules and URL policy still hold, and `file:` addresses are refused: serve server files over HTTP (`python3 -m http.server 8000`) and open `http://localhost:8000/…`. Screenshots are saved on the server so the chat there shows them.
- **Fallback and moving tabs.** If the desktop app isn't connected when a session opens its first page (or in `cavvy gui --server`, the terminal, or `-p` runs), it uses the server's own Chrome as before. A session whose tabs are already in the server's Chrome keeps them there when your Mac reconnects; its Browser pane on your Mac shows a **Run on this Mac** button in the bar to reopen those tabs (same addresses and active tab) on your Mac and close them on the server. If your Mac goes away while a session has pages on it, the agent's next browser call is told the browser on your Mac is gone (naming the last address if known) and its next navigate opens in the server's Chrome.
- **Other viewers.** A browser on `cavvy gui --server` or another machine viewing a session whose pages are open on your Mac sees `This page is open on your Mac.` in the pane.
- **Turning it off.** Set `"browser": { "lend": false }` in `~/.cavvy/settings.json` on your Mac (default `true`, user settings only) to keep server sessions in the server's own Chrome.

## Permissions on a server

A server is there to run agents freely, and it can be rebuilt. So in the Cavvy that `cavvy servers add` puts on a machine:

- Sessions start in **Bypass**: tools run without asking. `cavvy servers add` says so. To start them in another mode, set it in the server's own settings (Settings in its GUI, `/config` in its terminal app, or `permissions.defaultMode`); a mode asked for (`--permission-mode`, the mode picker) is always the one a session gets.
- In Bypass nothing asks: put only credentials on a server that you'd accept an agent using, and don't let one push where you'd want a say. In the other modes, what always asks is what reaches beyond the machine: a force-push, a push to the default branch (`main`, `master`, `trunk`), publishing a package, and commands that name Cavvy's own credentials or the server's folder (who may connect to it). What only the server itself would lose (`rm -rf ~`, `sudo`, a script piped into a shell) doesn't. Your own computer keeps its full list ([permissions](permissions.md)).
- Deny rules apply as anywhere.

This goes for every session of that Cavvy, whether you reach it from another machine or start it on the server yourself (`~/.cavvy/server/current/cavvy`). Another copy of Cavvy installed on the same machine keeps the rules of a computer of your own.

Claude Code and Codex apply their own sandboxes and rules to what they run: in Bypass they run under their own, and what they ask Cavvy about is theirs to decide, so the list above is what Cavvy checks when it's asked. Cavvy's sandbox is for models used with an API key, in Auto mode: on Linux it's bubblewrap, off until `"sandbox": true` in the server's settings; on a Mac it's Seatbelt, and on. `cavvy servers check` says which mode sessions start in and how the sandbox stands.

## Keeping it running, and updating

Where the server has systemd, Cavvy runs as a user service: started at boot, restarted if it crashes. That needs "lingering" for your user, which Cavvy turns on itself; where the server refuses, Cavvy still runs but won't come back after a reboot, and `cavvy servers check` gives the command an administrator runs to fix that (`sudo loginctl enable-linger <user>`).

On a Mac, launchd keeps it running and restarts it if it crashes. Starting at boot, with nobody signed in at the Mac, takes a LaunchDaemon (it runs Cavvy as your user, not as root), and installing one takes an administrator:

- If `sudo` on the Mac doesn't ask your user for a password, Cavvy installs it during set-up.
- Otherwise Cavvy runs until the Mac restarts, and set-up and `cavvy servers check` give the command to run on your own computer, in a terminal:

  ```bash
  cavvy servers boot mini
  ```

  `sudo` on the Mac asks for your password there, in that terminal; Cavvy doesn't see it. It takes effect at the next restart. What's running now isn't touched.

Either way the daemon's file is written by root on the Mac, from a script Cavvy sends: your account there is named by `sudo`, its home is the one the Mac has on record, and nothing is copied from a file an agent working as you could have changed.

```bash
cavvy servers                 # the servers you've added
cavvy servers check [name]    # is Cavvy running there, and what's missing
cavvy servers sync [name]     # sync now (--on / --off: keep it in sync, or stop)
cavvy servers login <name>    # sign Claude Code or Codex in there (--account <id>)
cavvy servers update <name>   # bring its Cavvy up to this machine's
cavvy servers rollback <name> # put it back on the version before its last update
cavvy servers stop <name>     # stop Cavvy there
cavvy servers boot <name>     # a Mac: start Cavvy at boot (asks for your password there)
cavvy servers remove <name>   # forget it here, and sign this machine out of it
```

A server runs the build of Cavvy that the machine setting it up runs. Where that build comes from depends on the Cavvy doing the setting up: run from a checkout, it makes the build from that checkout; the desktop app installed from a checkout (`bun run desktop:install`) carries the builds for Linux servers it was installed with (about 110 MB of the app), and on Apple silicon sends a Mac server its own program, so it carries nothing more for Macs; any other copy can't set a server up yet: it will download the build Cavvy published for it, and use it only if Cavvy's release key signed it, once builds are published ([publishing builds](releasing.md)). `update` restarts Cavvy there, which cuts off turns in flight and drops questions waiting for an answer, so it asks first when sessions are working (`Stop work on <name> to update?`). What was cut off isn't lost: see [after a restart](#after-a-restart). The new build is tried before the old one is given up: if it doesn't start, the build before it is put back and started. When a server the app is connected to runs another version that isn't newer, the app says so once (`box runs another version of Cavvy`, with **Update**), and the Machines menu keeps an update button on its row; if sessions are working there, it asks before stopping them. A server on a newer build than this machine's is left alone, so two machines that share a server don't each put their own version back; `--force` replaces it anyway.

An update that starts and then turns out not to work can be undone: `rollback` puts the server back on the build it ran before (kept there for this), asking first when sessions are working. `update` brings it level again.

`stop` waits until Cavvy there has closed its sessions and gone, and it stays stopped: a connection that was open says `Cavvy on <name> was stopped.` and doesn't start it again by reconnecting. Connecting again (`cavvy gui --server`, `cavvy servers update`) starts it.

`remove` doesn't stop Cavvy on the server or delete anything there. The line it prints puts the server back.

## After a restart

When Cavvy on a server stops while sessions are working and then starts again (an update, a reboot where it runs as a service, a crash), those sessions carry on by themselves: each shows its turn as stopped where it was cut off, then a new turn, **Continued after a restart**. A question a session was waiting on is gone with the restart; the session is told it was dropped, not refused, and asks again if it still needs to. Messages you had queued wait for you, as after any stop.

What doesn't carry on:

- A turn you had stopped yourself, or that had ended.
- Anything after `cavvy servers stop`: a server stopped on purpose starts again with nothing running. Stopped any other way (`cavvy host stop` on the server itself, its service manager), the sessions carry on at its next start.
- A session that Cavvy has already carried on three times within an hour: it says so and waits for you, in case it's what keeps bringing Cavvy down.
- A session that can't go on within a minute of the start, because its model isn't available there any more: it says so and waits for you.

## How a machine signs in

- The Cavvy service listens on loopback. Desktop connections need only SSH. The optional SSH relay and paired phones use separate iroh listeners.
- One Cavvy runs per user on a server, however many machines connect. A machine quitting or disconnecting doesn't stop it.
- The desktop opens an SSH tunnel while signing in over SSH. It gives the server a digest of a fresh random token and presents the token when it first connects. A browser or an older server uses a one-time code instead. Either way the first use must be within two minutes. The server keeps the sign-in in memory for twelve hours and forgets it on restart. Each new tunnel requires SSH authentication.
- On reconnect, the desktop can sign in through a private Unix socket on the same SSH connection. The first time, it also runs the regular SSH command so a server that refuses socket forwarding doesn't hold up the window. Both ask for the same sign-in. Once the socket works, later reconnects use one SSH login. The socket accepts only sign-in requests.
- When a connection drops, the desktop checks the new tunnel against the server it signed in to before letting a window use it. After sleep or a network change it checks the current tunnel first. A slow reply can arrive while Cavvy tries a replacement, in which case it keeps the original.
- `cavvy gui --server` signs out what it signed in when it ends (Ctrl+C, or its terminal closing), if the server can be reached then. `cavvy servers remove` signs the whole machine out: its open connections close and its tokens stop working.
- Agents on a server are the same user as Cavvy there, so file permissions don't keep them out of its folder. Cavvy's permission checker treats the server's own folder (`~/.cavvy/server`) as it does its credential files: the file tools are refused there, and a shell command that names it, or that runs `cavvy host` to sign a machine in, is asked about (not in Bypass, where nothing is). That's a guard against an agent wandering in, not a wall against one set on it.

`cavvy host` is what the server runs (`cavvy host run`, started by the service). You don't need to run it yourself.
