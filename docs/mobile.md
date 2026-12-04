# Cavvy on your phone

Cavvy's phone app shows the sessions on your Mac and on your servers, and lets you follow and answer them. It pairs once with the Cavvy on your Mac; after that it reaches your servers by itself, so it keeps working with the Mac shut, and your Mac over your Wi-Fi or, away from home, through one of your servers.

## Pairing

In the desktop app, open **Settings → Phone** and press **Add phone**. A code appears: scan it with your phone's camera, or from the app. It's good for two minutes, once; **New code** makes another.

The code holds where to reach your Mac on your network (its addresses, and its `.local` name), the port, a fingerprint of your Mac's certificate, and a one-time code. The phone connects to that port over TLS, checks the certificate is the one in the code, and trades the code for a token of its own. It sends its name and its SSH public key along. The phone keeps the token and its private key; your Mac keeps only a hash of the token (`~/.cavvy/phones.json`) and the public key.

From then on the phone connects to your Mac with its token whenever the desktop app is open. It can do there what a window can. On the same network it tries every address from the code at once, so when your Mac moves to another network, its `.local` name still finds it without waiting on the old address.

### Away from home

When the phone isn't on your Mac's network, it reaches your Mac through one of your servers. While a phone is paired, your Mac keeps an SSH tunnel to each server that has the phone's key: a port on that server's own loopback that leads back to the port phones connect to on your Mac. It writes that port into `~/.cavvy/server/door/<phone id>` there. The phone, signed in to the server with its own key, reads its file (`door`, the one other thing its key may run) and forwards to that port. Inside it, the phone speaks TLS to your Mac and takes only your Mac's certificate, as on your network, so the server passes along what it can't read.

The phone tries your network first and, if your Mac hasn't answered within a second or so, the servers too, and keeps whichever answers first. Your Mac's page on the phone says **Connected through *server*** when it went that way. This needs your Mac awake with Cavvy open, and at least one server it's connected to. Anything on that server can knock on the tunnel's port, as anything on your network can knock on your Mac's: without a phone's token, your Mac turns it away.

### What your Mac listens on

Cavvy listens for phones only while one is paired or a code is showing: on every network interface, on one port it chose the first time (47815 if it was free) and keeps, since phones remember it. Its certificate is made on your Mac the first time (`~/.cavvy/phone/`), and phones pin it.

That port serves the pairing and the phones' connections and nothing else. A request from a web page is refused: a page always says which site it's from, and the only origin let in is the phone's own end of its connection (`http://127.0.0.1:<port>`, as React Native names it). So is any connection without a phone's token.

The first time Cavvy listens, macOS may ask whether to accept incoming connections for Cavvy. **Allow** it, or the phone can't reach your Mac. If another Cavvy on the Mac already holds the port, pairing says so: quit that one first.

## Your servers

When a phone is paired, your Mac puts the phone's key on each of your servers, over its own SSH connection. The same happens when you add a server later. The phone asks your Mac for its servers when it connects: where each one is (as `ssh` on your Mac resolves it: address, port, user), its host keys as your Mac knows them, and whether the phone's key is there yet. It then connects to each server itself over SSH, checking the server's key against those.

On a server the phone's key can do two things only:

- run Cavvy's phone script, which starts Cavvy there if it isn't running (not one you stopped on purpose, unless the phone is connecting rather than coming back by itself) and makes a sign-in code, as your Mac's own connection does;
- forward a port to that server's own loopback, which is where Cavvy listens.

It has no shell or terminal, and no agent or X11 forwarding. Its line in `~/.ssh/authorized_keys` there says so:

```
restrict,port-forwarding,permitopen="127.0.0.1:*",command="sh .cavvy/server/phone.sh <id> '<name>'" ssh-ed25519 AAAA… cavvy-phone:<id>
```

What you see when the phone can't use a server:

| | |
|---|---|
| Your Mac couldn't put the key there (the server didn't answer, or refused) | The server shows why. Your Mac tries again when the phone next asks. |
| The server is reached through another host (`ProxyJump`, `ProxyCommand`) | Not reachable from the phone. |
| Your Mac has no host key for it | Not reachable from the phone until your Mac has connected to it. |

The phone reaches a server only if the server lets it in: a firewall that allows SSH from your home network only keeps the phone out when it's on mobile data, and with it your Mac when you're away.

## Removing a phone

**Settings → Phone → Remove** signs it out at once: its token stops working and its open connections close. Its key is taken off each server, and its sign-ins there end. A server that can't be reached then is tried again when Cavvy next starts, or when Settings → Phone is opened. Removing a server in the desktop app takes the phones' keys off it too.

To pair the same phone again, add it again: it keeps its place, with a new token.

## The app

The app opens on **Sessions**, one of two tabs at the bottom (with **Settings**); the round **+** beside them starts a new session. Sessions lists every machine's sessions in one list: those waiting on you first, then pinned, then the latest. Each row starts with the mark of the agent that runs it, ringed while it works or waits on you, and says when it last moved, how it stands (working, waiting on you), its project and its server; a blue dot marks one that finished since you last looked. Swipe a row left to rename or archive it. The pills above the list narrow it: Needs you, Working, Unread, Settled. At the top are the archived sessions (to restore one) and search. Search matches titles as you type and, from two letters on, what was said in every connected machine's sessions; a match opens its session at that message.


A session elsewhere that finishes, stops with an error or needs you says so at the top of the screen, with **Open**, while the app is open. (With the app closed, nothing tells you: that needs Apple's push service, which needs a paid developer account.)

In a session, the conversation reads from the bottom up, with what you write floating under your thumb. Hold one of your messages to copy it, fork from it or rewind to it. The title at the top, and **···** beside it, open the session's menu, each row there only when it applies:

- **Changes**: what the session changed (uncommitted, on the branch, in the last turn, Cavvy's own edits), each file's diff, **Commit** (with a message drafted for you if you ask) and **Push** (and open a pull request, or see the open one's checks). A finished turn that changed files also links to its changes.
- **Agents** and **Background tasks**: what runs for the session, each to read or stop; a line under the title says while some run. **Scripts**: the project's scripts, to run in a terminal, add or edit.
- **Terminal**: a shell on the session's machine in its folder (keys a phone lacks are above the keyboard); it keeps running when you leave it. **Browser** and **Simulator**: what the agent sees there, live; tap, scroll and type into it.
- **Find** in the conversation; **Plan** (save it, or implement it in a new worktree); **Goal**; **Schedules**.
- **Fork**, **Rewind…** (back to before a prompt, with its files or without), **Compact conversation**, **Share as Markdown**, **Account** (for a CLI with several), **Restart** the agent's CLI, **MCP servers**.
- **Rename**, **Pin**, **Settle**, **Archive** (a session in a worktree of its own asks whether that goes too) and **Delete**; archive and delete offer **Undo**.

While the agent uses the browser or the simulator in a turn, a small live view of it floats over the conversation, as on the desktop, until a few seconds after the turn ends. Tap it to open that pane, drag it to another corner, pinch it bigger or smaller (it comes back where and how big you left it), or close it with **✕** for the rest of the turn. The browser shows the agent's page at the agent's size, so watching it doesn't change what the agent sees; opening the pane fits the page to the phone, as the desktop's pane does.

A folder whose settings can run commands (its `.claude/settings.json`, say) asks before a session there opens, as your Mac does: **Trust this folder**, or **Open without them** for this run of Cavvy there. A turn stopped by a plan's limit gets a card above the box: wait for the reset, or carry on with another account.

Under the box:

- **+** attaches up to four photos;
- the **model** (a grey pill with a chevron) opens the effort and the models: one provider at a time, starting with the one in use, plus **Recent** (the last five you picked on that machine) and a search across every provider;
- the **mode** opens the permission modes. Bypass is offered only where its machine allows it.

While the agent works, the box steers it or queues for after the turn, as your desktop setting says, and the button shows which; with the box empty it stops the turn. What you wrote that never reached the agent comes back into the box, and what's in the box stays there when you leave the session, as on the desktop (not what looks like a key or a sign-in, which goes when the app closes). A finished turn folds into "Worked for …"; press it to see each step, and a step to see its command, output or diff. Under a reply, the copy button copies it.

What you send shows at once and rises from the box; the agent's work and words come in as they happen, its reply a few words at a time. What was there when you opened the session just shows.

**New session** asks what to work on: pick the machine and the folder (recent ones, another, or one of the repository's worktrees, or a new worktree), the model and the mode, and say what to do. The button at its top right runs the same task on two to four models at once, each in a worktree of its own, as **Compare models** does on your Mac.

### Settings

Settings is the second tab. **This phone** holds what the phone keeps itself: its appearance (as the system, light or dark). **Machines** lists your machines and how each is reached (connected, through another, off, or what's wrong); **Add a Mac** pairs another. Each machine opens its own page. One that can't be reached says why at the top, with what fixes it (**Try again**, or **Pair again** when it signed the phone out). Then comes what its desktop Settings has: **General** (what new sessions start with, what a message sent mid-turn does, compacting, web search, the browser and simulator tools, and whether Bypass may be chosen), **Providers** (turn on a CLI's plan, add or remove API keys, and a CLI's accounts), **Plugins**, **Usage** (cost and tokens over a range, and each plan's limits with when they reset) and **About** (its version and updates). A Mac's page also has **Servers**, to add one, update Cavvy there, stop it or remove it, and **Phones**, to see the phones paired with it, remove one, or show a code for another. **Show only its sessions**, at the bottom, takes you back to Sessions with the list narrowed to that machine; the × on its pill there undoes it. A change takes effect as you make it, as on the desktop; only an API key waits for **Save**, and the phone never shows it again.

A machine that isn't connected says so at the top of each of its screens; what it said last, while the app has been open, shows greyed. Servers and Phones are asked of the Mac, so they need it connected. A server is updated by the Mac it came from, when the Mac says it's behind.

At the bottom, **Recently deleted** lists every connected machine's trash (kept a week) to restore from, and **Continue from your terminal** lists the Claude Code and Codex conversations started outside Cavvy in a folder of a machine: tap one to carry it on in Cavvy.

Signing a CLI account in runs that CLI's own sign-in in a terminal on its machine, as on your Mac: adding an account opens it, and so does an account's **Sign in**.

What the phone leaves out on purpose: keyboard shortcuts, opening files in an editor, and Cavvy's themes (the phone follows light or dark).

### When a machine can't be reached

| What you see | Why, and what to do |
|---|---|
| Connecting… / Reconnecting… | It's trying, waiting longer between tries. It tries again at once when you come back to the app. |
| Can't reach *Mac* | Cavvy isn't open there, or your Mac is asleep; away from home, none of your servers could be reached either. |
| *Mac* signed this phone out | The phone was removed in Settings → Phone. **Pair again**. |
| Something else answered as *Mac* | Something at your Mac's address doesn't have its certificate. |
| Allow Cavvy on your local network | iOS asks once; it's in Settings → Cavvy → Local Network. |
| *Server* doesn't know this phone | Its key isn't on the server: your Mac puts it there when the phone next asks. |
| *Server*'s identity changed | The server's host key isn't one your Mac knows. Connect from your Mac first. |
| Cavvy on *server* was stopped | It was stopped on purpose. **Start** starts it. |

The phone can be paired with more than one Mac. Pairing a Mac it already has (after it signed the phone out, say) replaces it rather than adding it again.

**Forget** (at the bottom of a Mac's page in Settings) signs the phone out on both sides when that Mac can be told; otherwise remove the phone in its Settings → Phone too.

While a turn runs, what you send waits above the box until the turn takes it: **Up next**, as on your Mac. × takes one out (with Undo); tapping it offers the rest: steer it in now, move it up or down, or edit it.

`/` at the start of the box lists the session's commands, `@` its folder's files (and its MCP servers' resources), `$` its skills, as on your Mac; tap one to put it in, and a command that takes nothing runs at once. Commands your Mac runs in its window (`/model`, `/mcp`, `/rewind`, `/settings`…) open the phone's own screen for them. The session's menu has its **MCP servers** and the **Secrets** you gave it.

Signing in to an MCP server from the phone opens its page in the phone's browser. That page ends by calling Cavvy on the session's machine at `127.0.0.1`, which the phone's browser can't reach, so it fails to load: paste its address into the MCP sheet and the phone hands it to that machine. A CLI's own browser sign-in ends the same way and can't be handed over: finish it in Cavvy on your Mac. Sign-ins with a code to enter, a code to paste back or a token work on the phone.

### Building it

The app is in `mobile/`, an Expo (React Native) project. `ios/` and `android/` are generated (`npx expo prebuild`) and not checked in. It uses the server's protocol and timeline from `src/server` and the desktop's pure helpers from `gui/src/lib`, so what a session shows is worked out the same way on both.

Its own native module, `mobile/modules/cavvy-link`, holds the phone's two connections: SSH (SwiftNIO SSH on iOS, JSch with Bouncy Castle on Android) and the pinned TLS link to your Mac (Network.framework on iOS, `SSLSocket` on Android). Each is offered to the app as a port on the phone's loopback. The phone's ed25519 key is made on the phone: in the Keychain on iOS; on Android its seed is sealed by a key in the Android Keystore. Neither can be restored to another phone: the app keeps no backups.

To work on it against the demo server:

```sh
bun run gui:demo --port 47900 --token <token>      # in the repository
cd mobile && npx expo run:ios                       # or run:android
xcrun simctl openurl booted "cavvy://dev?url=ws%3A%2F%2F127.0.0.1%3A47900%2Fws&token=<token>&name=Dev"
```

The `cavvy://dev` link connects to a Cavvy on the Mac's own loopback, so it's for a simulator (on Android, `adb reverse tcp:47900 tcp:47900` first). Only a development build takes it, or one made with `EXPO_PUBLIC_DEV_LINK=1`. Pairing with the demo server works too: its Settings → Phone shows a code.

### How fast a tap is

Each tap is timed on the phone, from the finger lifting to the frame that shows its result: in place (a row opening, a sheet starting), and shown (a screen or sheet with its content, a message sent showing in the conversation, an answer taking its card away). The times go to the log as `[tap] …: <ms> ms`. A build made with `EXPO_PUBLIC_TAP_LOG=1` also keeps them in the app's storage, under `tap-samples`, to read off a device.
