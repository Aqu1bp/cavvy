# The problems log

Cavvy notices many of its own failures: a request the server couldn't answer, a part of the window it couldn't draw, the server stopping. It keeps each one in a log on your machine, so a bug that happens while you work can be found afterwards. Nothing in it is sent anywhere.

```
cavvy problems                    what went wrong, the same problem once, the latest first
cavvy problems --json             the same as JSON, with whole stacks
cavvy problems --server <name>    what went wrong on one of your servers
cavvy problems --session <id>     only what happened in that session
```

```
14 problems of 3 kinds, newest first.

12×  server  session.open: TypeError: undefined is not an object (evaluating 'a.b')
     last 2026-12-03 14:02 · first 2026-12-01 09:11 · 1.0.0 4f748d16a2c1
         at open (src/server/engine.ts:123:4)
 1×  main  The server stopped (exit code 1)
     2026-12-03 14:02 · 1.0.0 4f748d16a2c1
```

Problems that say the same thing, numbers aside, are listed once with how often they happened, when first and last, and in which versions. An agent can read this and triage it; `--json` gives it each group's full stack and the hashes of the sessions it happened in.

## What's recorded

| From | What |
|---|---|
| `server` | A promise nobody waited for, an exception nothing caught, a request that failed by the server's own fault, and failures nobody is shown (a session that couldn't be carried on after a restart, a title or branch name that couldn't be made, plan limits that couldn't be read or saved) |
| `window` | A part that couldn't be drawn ("Couldn't render this part"), an exception in the window's own code, a promise nobody waited for, errors and warnings in its console, and [the sidebar saying something else than the open session](#when-the-sidebar-and-the-session-disagree) |
| `main` | The desktop app's own process: the server stopping (with the last it printed) or not starting again, the window's page crashing, its own uncaught failures |
| `host` | On a server: the same as `server`, kept on the server and read from your machine with `--server` |

A browser tab opened with `cavvy gui` tells the server it came from; the desktop app's window tells the app, which keeps it even when the server is down.

Each entry has the time, the version and build, where it's from, what it says and where it was thrown. Before it's written, these are taken out: keys and tokens (as everywhere else), home folders (`~`), email addresses and `user@host`, IP addresses other than this machine's own, and account ids and names. A session is kept as a hash of its id, never the id: `--session` hashes the id you give it and compares.

## When the sidebar and the session disagree

Some bugs fail nothing: the window just shows something that isn't so. One is checked for. A session's row in the sidebar and the session open in the window are told how it's doing separately, so one can be left behind: a tick on a session that's working. When the row and the session on screen have said different things for ten seconds (being told takes under a second), the window asks each place that knows and records what it said:

```
1×  window  Sidebar: the row says idle while session <session> says running
    2026-12-03 21:40 · 1.0.0 4f748d16a2c1
        for 10 s or more, on a server
        the row is that machine's: yes
        that machine's own list says: running
        this computer's Cavvy holds: idle (server connected)
```

Read from the bottom, this says where the update stopped. Here the server lists the session as working and this computer's Cavvy, which watches the server for the sidebar, still holds "idle": it was lost between the two. Had this computer's Cavvy held "running", the window dropped it; had the server's own list said "idle", the server worked it out wrong. A session on this computer has no line for the watcher. `cavvy problems --session <id>` finds a session's.

## Where it is, and how big

`logs/problems.jsonl` in Cavvy's folder (`~/.cavvy`), one line of JSON per entry, readable only by you. At 1 MB it becomes `problems.1.jsonl`, replacing the one before, so the two never hold more than 2 MB.

Writing happens only when something fails. The same problem again within a minute is counted and written once with its count, and a process writes at most 30 lines a minute (and, as it ends, the counts it was still holding), so something failing in a loop costs no more than that.
