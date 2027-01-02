# Cavvy for iPhone

Your sessions on your Mac and your servers, from anywhere. Everything the Mac window does is there: the conversation, approvals, changes, files, terminals, the browser, the simulator, git, settings.

```bash
bun install && (cd gui && bun install)     # once, at the repository's root
cd mobile/app && xcodegen                  # writes Cavvy.xcodeproj
xcodebuild -project Cavvy.xcodeproj -scheme Cavvy -skipPackagePluginValidation \
  -destination 'platform=iOS Simulator,name=iPhone 18 Pro' -derivedDataPath build build
```

SwiftTerm brings a build plugin that writes its version into a source file, which Xcode asks about once; the flag answers it.

## How it's put together

- `../core` is the window's own state code (`gui/src/state`, `gui/src/lib`), bundled into `Script/core.js` by a build phase and run in JavaScriptCore by `Core/Engine.swift`. What a session is, what a button does and what's said about it are decided there, as in the window. A rule belongs in that code, not in Swift.
- `Core/Link.swift` reaches the machines over [iroh](https://iroh.computer): by key, directly where it can, through a relay where it can't. `src/link` is the other end.
- `App/` draws. `Live` and `Watch` hold one of the core's views (`../core/src/views`); `Store.act` does something by its name (`act({…})` in the core). Settings and most panels are pages the core describes and `PageView` draws.
- The browser's and the simulator's pictures come over a socket of their own (`App/Stream.swift`); terminals are drawn by SwiftTerm (`App/Terminal.swift`).

The phone bundles use shared logic from [`lib`](../../gui/src/lib) and [`state`](../../gui/src/state). Keep desktop components, JSX and CSS out of both scripts. Put shared parsing or state in a TypeScript module so SwiftUI can use the result without loading a desktop view. Run `bun mobile/core/build.ts --check` from the repository root to verify the imports.

Every method in `src/server/protocol.ts` is asked by the phone or listed in `../core/parity.ts` with why not: `test/mobile-parity.test.ts` fails for one that's neither.

What it does for the person using it, and what it can't, is in [docs/mobile.md](../../docs/mobile.md).

## Checking a slow connection

From the repository root, run the bundled phone core against an isolated server with a mock model.

```bash
bun --no-env-file scripts/mobile-link-bench.ts --runs 5 --rtt 300 --kbps 400
bun --no-env-file scripts/mobile-link-bench.ts --history --kbps 128
bun --no-env-file scripts/mobile-link-bench.ts --conversation --kbps 128
bun --no-env-file scripts/mobile-link-bench.ts --large --kbps 64
bun --no-env-file scripts/mobile-link-bench.ts --upload --kbps 64 --runs 1
bun --no-env-file scripts/mobile-link-bench.ts --idle --kbps 128 --runs 1
bun --no-env-file scripts/mobile-link-bench.ts --idle --draft --kbps 128 --runs 1
```

The two sockets share the bandwidth in each direction. The clock starts after the iroh connection is available and stops at the views sent to Swift. Pass `--core <previous core.js>` to compare clients on the same server.

- `tapMs` ends when the latest reply text is available. `drop` interrupts both sockets. `background` also makes the machine unreachable until the phone comes back to the foreground.
- `--history` uses 300 recent sessions and 300 archived ones. Compare the first list with `fullMs`. After a restart, compare the saved chat with `relaunchReplyMs`, when a new reply is available.
- `--conversation` opens a 40-turn chat and scrolls up for 1.2 seconds before pressing **Show earlier**. `--large` backgrounds the app partway through one large message. A slow transfer should finish on the two original sockets.
- `--upload` switches apps partway through sending a large paste and checks that it arrives once on the original connection.
- `--idle` leaves both sockets open and stops delivering bytes on just the chat. It times a send through the next reply and checks that the server completed the turn exactly once. Add `--draft` to spend three seconds finishing an existing draft before pressing **Send**.

Also check on iOS. Open a chat, type a draft, switch apps, and send a message from another window. Return to the chat and check that the new reply appears once and the draft remains. Repeat with a network interruption, then quit and relaunch. Check that a saved chat is readable before its machine answers and that it catches up once the connection returns.

## Checking chat motion on iPhone

Use an isolated project with the mock model and a nonzero chunk delay. Record the screen so you can step through the first frames after Send.

- In a conversation longer than the screen, type a five-line prompt containing `perfreply 6000 32 55`. Send it once with a screenshot and once without. Watch the same line of the previous answer as the composer collapses. It should move smoothly into place, without dropping and jumping back. Check that the prompt appears once and its picture keeps its space.
- Scroll up while the reply streams. The paragraph you stopped on should stay put. Tap **Latest**, then check that the end stays visible through the final line and copy button.
- Open **Side chat**, type without tapping the field, send, go back, and reopen it. Type again without tapping. Check for a caret, an expanded composer, and an enabled Send button once you type. Go back with a draft and check that reopening restores it. Repeat from a parent session with the keyboard up.
- On a fresh simulator, tap the software keys directly. Attach a screenshot, type a second line after leaving Photos, and send. The keyboard should stay open for a follow-up. Swipe down on the composer to dismiss it, then tap Reply and type again.

## Look

- Colours are `gui/src/styles/tokens.css`; a theme's come from its three in `src/themes/builtin`. The scenes are Metal shaders (`App/Scenes.swift`), and hold still with Reduce Motion.
- Glass is only on what floats. Cards, diffs and lists are solid.
- Fonts: Geist and Geist Mono, SIL Open Font License, instanced from `@fontsource-variable`.
