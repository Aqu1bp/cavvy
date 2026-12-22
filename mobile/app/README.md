# Cavvy for iPhone: a prototype

How the app looks and feels, before any of it is real. The sessions, replies and machines are made up (`App/Seed.swift`), and `App/Engine.swift` plays scripts in place of agents. Nothing connects to anything.

```bash
cd design/mobile && xcodegen          # writes CavvyPrototype.xcodeproj
xcodebuild -project CavvyPrototype.xcodeproj -scheme CavvyPrototype -destination 'platform=iOS Simulator,name=iPhone 18 Pro' -derivedDataPath build build
```

Launch arguments open a screen directly: `-open sso|hooks|flaky|search|changes|plan|new|settings|appearance`, `-theme cavvy|night-rain|fireflies|orbit|bloom|komorebi`, `-scheme light|dark`.

- Colours are `gui/src/styles/tokens.css`; a theme's come from its three in `src/themes/builtin`.
- The scenes are redrawn for a phone as Metal shaders (`App/Scenes.swift`), compiled when the app starts. They pick up as more agents work, and hold still with Reduce Motion.
- Glass is only on what floats. Cards, diffs and lists are solid.
- Fonts: Geist and Geist Mono, SIL Open Font License, instanced from `@fontsource-variable`.
