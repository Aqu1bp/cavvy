# The phone app: what it does and how it's built

The iPhone app is another Cavvy window, without a screen of the Mac's. It runs the window's own state code
(`gui/src/state`, `gui/src/lib`, `src/server/timeline.ts`) in JavaScriptCore, and draws it in SwiftUI. Only the screens
and what only a phone has (camera, Lock Screen, haptics, background refresh) are the phone's own.

## Parts

| Part | Where | What |
|---|---|---|
| Link | `src/link` | Each machine's end of the connection: an iroh endpoint (encrypted, by key), found from anywhere, relayed when no direct path opens. It hands a paired phone a sign-in and carries its connections to the Cavvy there. |
| Core | `mobile/core` | The window's state code bundled for JavaScriptCore: `platform.ts` in place of the GUI's, `hub.ts` the phone's own (empty) machine whose "servers" are the Mac and the servers, `views/` what each screen shows, as JSON. |
| App | `mobile/app` | SwiftUI. Draws views, calls actions. |

## What the user sees

- **Pairing.** Mac: Settings → Phone shows a QR code, good for two minutes. The phone scans it, says the Mac's name and
  the servers it brings, and they're in the list. The Mac says "<phone> connected". A wrong or old code: "This code has
  expired. Show a new one on your Mac."
- **A machine that can't be reached** keeps its sessions listed as last heard, with no ring, and says "Offline" in the
  machine menu. What's typed isn't lost. Rename, pin, archive, delete are done when it's back (as on the Mac).
- **Removed on the Mac** (Settings → Phone → Remove): the phone is cut off at once and that machine says "Removed. Scan
  its code to connect again."
- **Another version** of Cavvy there: the sessions still open; what that version can't do says so when it's tried.
- **A message sent as the connection drops** goes back to the box, never "sent".

## Rules

- No rule is written in Swift. A decision is in the core (`src/`), in `gui/src/lib` or `gui/src/state`; Swift asks.
- Every method in `src/server/protocol.ts` is used by the phone or listed in `mobile/core/parity.ts` with why not
  (`test/mobile-parity.test.ts` fails on one that's neither).
- Nothing on the Mac changes how it looks or behaves unless it's said here: the Phone page in Settings, and pairing.

## Order

1. Link and pairing. 2. Sessions: list, transcript, composer, approvals, questions, plans, new session, queue,
sub-agents, background. 3. Code: changes, commit, pull request, branches, worktrees, files, search, rewind, fork.
4. Terminal, browser, simulator. 5. Settings, accounts, sign-ins, servers, MCP, plugins, usage, schedules, side chats,
themes, suggested tasks. 6. Notifications, Lock Screen, background refresh; security review; test on the phone.
