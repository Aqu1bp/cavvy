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

Every method in `src/server/protocol.ts` is asked by the phone or listed in `../core/parity.ts` with why not: `test/mobile-parity.test.ts` fails for one that's neither.

What it does for the person using it, and what it can't, is in [docs/mobile.md](../../docs/mobile.md).

## Look

- Colours are `gui/src/styles/tokens.css`; a theme's come from its three in `src/themes/builtin`. The scenes are Metal shaders (`App/Scenes.swift`), and hold still with Reduce Motion.
- Glass is only on what floats. Cards, diffs and lists are solid.
- Fonts: Geist and Geist Mono, SIL Open Font License, instanced from `@fontsource-variable`.
