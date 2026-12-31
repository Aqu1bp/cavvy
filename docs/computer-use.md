# Computer use

Agents can use the apps on your Mac, in the background, while you go on working: "add these to my Reminders", "export the drawing that's open in Preview as a PDF", "click through the Mac app I'm building and see what breaks". It's off until you turn it on in **Settings → General → Computer use** (`computerUse.enabled` in your user settings; a project's settings can turn it off, not on).

It works with every provider. API models get two tools, `ComputerSnapshot` and `ComputerAct`; the agent CLIs (Claude Code, Codex, OpenCode, Grok Build, Antigravity) get the same two from Cavvy's MCP server. In the terminal app it works the same way.

## Setting it up

macOS asks you for two permissions, both in System Settings → Privacy & Security, for an app called **Cavvy Computer Use**:

- **Accessibility** (macOS 27 calls the page **Device Control and Data Access**): reading and using other apps. Nothing works without it.
- **Screen & System Audio Recording**: pictures of a window. Optional: agents work from text, and need a picture only for what has none (a drawing, a game).

Settings shows a row with **Open** for each one that's missing, and the first time an agent needs one, Cavvy asks you there and goes on once the switch is on. If the app isn't in macOS's list, quit System Settings and open it again: it keeps an old list while it's open.

The permissions go to that small app and not to Cavvy, because whatever Cavvy may do, every command an agent runs could do too. A Cavvy signed with a certificate has a helper that works only for that Cavvy. One built without a certificate, or run from source, builds its own, which macOS treats as another app: you allow it separately, and again after each build that changes it. That one can't tell Cavvy from another program that starts it.

## What an agent sees and does

- **Text first.** A window comes back as an outline of its buttons, fields, text and rows, each with a ref like `[e12]`. An action returns what changed, once the window is done with it: when it has been still for a moment, and after a page it loads has come. Steps an agent already knows (a form's fields, then its button) can go out together. What's scrolled out of view is left out, and the outline says where there's more: an agent can read one part whole, and act in it, without scrolling. A password field says only whether it's filled in. A screenshot is taken when the agent asks for one.
- **Your pointer, your front app and your typing stay yours.** Clicks and keys go to the app itself, not through the pointer or the keyboard. Its window stays behind yours. An open menu is the exception: macOS brings its window up, and sends your keyboard to it. So menus open only once you've paused in typing, are closed again in a fraction of a second, and your windows go back in front.
- **Any app you name**, open or not: "use Device Hub to look at my iPhone". Apps are found by name in your Applications folders, inside other apps too (Xcode's).
- **You see where it works.** The window an agent is using has a blue glow and a tab, "Cavvy is working here", on its top edge (inside it where the screen has no room above). The agent has its own blue cursor there, which says what it's doing (Clicking, Typing, Choosing, Scrolling, Dragging) and gets to each place before anything happens at it, in a seventh of a second at most. It all stays at that window's level, behind whatever covers it, and goes when the turn ends. A window with a shape of its own, as iPhone Mirroring's, has the glow round what's visible of it. Clicks go through it, and the agent's screenshots don't have it.
- **Take the window over whenever you like.** Click, scroll or type in the window an agent is using, and it stops there: it does nothing more in it until it has read what you changed. To know this, the helper counts where your clicks and keys go, never which keys.
- **An app you're using yourself.** The agent works in another of its windows, and waits for a pause in your typing before it does what would move the keyboard. If there's none within a few seconds, it does nothing and is told you're busy.
- **Other desktops too.** An agent can use windows that are on another desktop, as when you're in a full-screen app.
- **One session at a time** uses an app, until its turn ends; another is told to try again. A Claude Code or Codex session's own sub-agents share its window there: they can move it from under each other. Cavvy's desktop and terminal apps don't know of each other's here.
- **Esc** stops an action under way, a long text partway through included.
- **Your own browser.** Chrome and browsers built on it keep a page's contents to themselves until they're told a screen reader is there. The agent's first look at one tells it so, which takes about 2 seconds, and that's undone 2 minutes after the last use. A window covered whole by another of the same browser shows no page: it's brought before that one, or, while you're in the browser yourself, moved aside until the turn ends.
- **The screen stays on** while an agent uses apps, and for ten minutes after it last did if it's still working, so the Mac doesn't lock itself partway ([keep awake](desktop.md#using-it), on by default).
- **When the Mac is locked** macOS hides every window, and the agent is told so. It can go on once you unlock it.

## Permissions

You allow apps one at a time, for reading and using both, in Manual, Accept edits and Auto: **Allow once**, or **Always allow** the app in this project. Plan mode allows reading what you've allowed, and no acting. Bypass doesn't ask.

On Claude Code, Codex and Antigravity their own mode decides instead ([Cavvy's tools](subscriptions.md#cavvys-tools)): in Auto their reviewer judges each use of an app (Antigravity's asks you), and in Manual and Accept edits you're asked, unless you've allowed the app. What's refused below is refused there too; what asks below is for their mode to decide.

As rules: `Computer(Notes)` or `Computer(com.apple.Notes)` names an app, `Computer` alone every app but the ones below.

- **Terminals, Script Editor and Automator** are refused: commands typed there would get past your rules for commands. A rule naming the app allows it, but never for the terminal or editor `cavvy` itself runs in.
- **A file an app is opened with** goes by your rules for reading files too: one outside the project, or that may hold credentials, asks even when the app is allowed.
- **System Settings** asks every time, unless a rule names it.
- **Password apps** (Passwords, Keychain Access, 1Password and others) can't be used in any mode.
- **Cavvy itself and macOS's own prompts** can't be used in any mode either: they're where you say yes. That includes Cavvy's page (`cavvy gui`) in a browser.
- **The Mac's own shortcuts** (log out, lock, force quit, pictures of the screen) and the Services menu, which runs other apps' commands, can't be used.

What an app shows is something an agent can be misled by, as a web page is. Think of who can write to an app before you always allow it.

## Limits

- Dragging inside web pages and Electron apps doesn't work in many of them.
- Whether a page is still loading is known in Chrome and browsers built on it. In others (Safari, Firefox), a page that takes longer than about half a second to start showing has to be waited for by text.
- What an app draws itself (some games and design tools, an iPhone's screen in Device Hub or iPhone Mirroring) has no outline: agents use screenshots and places in them. On an iPhone's screen, characters no key types (é, 好) are left out, and the agent is told.
- Pictures need macOS 14; the rest works from macOS 13.
- It's for the Mac Cavvy runs on: sessions on a server don't have it.
- Cavvy's page in a browser is known by its window's title, so it counts while it's the tab that shows.
