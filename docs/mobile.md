# iPhone app

Your sessions on your Mac and your servers, on your iPhone, from anywhere. It's another Cavvy window: what the desktop app's window does with a session, it does too. It isn't in the App Store yet; [mobile/app](../mobile/app/README.md) says how to build it.

With the separate Compact model, [offline dictation](dictation.md) works on iPhone and iPad without pairing. Tap **Draft offline** to start.

## Connecting

In the desktop app, open **Settings → Phone** and scan the code with the iPhone app. A code lets in one phone, and is good for two minutes and only while that page is open.

The servers your Mac is connected to come along: each is told about the phone over the Mac's own SSH connection, and from then on the phone reaches it directly. The Mac can be asleep or off, and the servers' sessions still work. A server you add later is told when the Mac connects to it, and one can be added from the phone as well: tap the title of the sessions list → **Add a machine** → **Add a server**.

A server is added through a Mac you've paired, which reaches it over SSH with its own keys, checks its key with you, and copies Cavvy to it. Where the server only lets that Mac in with a password, **Use its password** opens a terminal on the Mac with the command that copies the Mac's key over: you type the password there. Once added, the phone reaches the server without the Mac.

There's no account and nothing to set up on your network. Phone and machine find each other by their keys over [iroh](https://iroh.computer), and connect directly where the networks between them let them. Where they don't, iroh's public relays pass the traffic on. It's encrypted between the phone and the machine, so a relay can't read it, but it does see that the two are talking and from which addresses.

The phone connects independently of the [desktop SSH relay](servers.md#when-wi-fi-blocks-ssh). Changing that setting doesn't pair or unpair a phone. On a computer running Cavvy, `CAVVY_RELAYS` can specify a comma-separated list of iroh relay URLs. Use HTTPS for the SSH relay. The phone learns the computer's relay address during pairing.

A machine that can't be reached says **Offline**, and its sessions stay listed as they were last heard.

## What a phone may do

Anything you can at that machine: it runs commands as you. So only add a phone that's yours and has a passcode. Its key is in its Keychain and never leaves it.

**Settings → Phone → Remove** cuts a phone off at once, on the Mac and on the servers that Mac told about it. On a server it's out for every computer that told that server about it.

- A server that can't be reached as you remove a phone still lets it in until that Mac next connects to it. If you took the server out of Cavvy before that, add it again under the same name: the phone is then removed as it connects.
- When the Mac is signed out of a server and the server can't save its list of phones, `cavvy servers` says so and the app doesn't.

A machine listens for phones only while a code is showing or it has a phone, and answers only the keys on its list.

## Using it

- **Sessions** lists every machine's, or one's: tap the title. What needs you, what has finished since you looked and what's working come first, then the rest by day. Swipe a row to pin, snooze or archive it, and hold it for the rest.
- **A session** has the conversation, approvals, questions, plans, the queue, steering and Stop as on the desktop. The panels button opens its changes, files, terminal, browser, simulator, side chats and background work.
- **Live previews** show the browser page or simulator the agent is using. They float over the chat: drag one to either side, pinch it or pull its corner to resize it, and the app remembers. Tap the picture to open the full panel, or tap **×** to hide that preview for the rest of the turn. Pages available only on your Mac have no preview.
- **The browser** is the one on the machine the session runs on, as in the desktop's pane: what you open there, the agent can see. A page can be shown at the phone's width or a desktop's (one also open in the Mac's window keeps that window's), and **Open on this iPhone** opens it in Safari. A link to `localhost` in a conversation or a terminal opens on the phone too: the port is brought over the connection.
- **The simulator** needs a Mac with Xcode, as on the desktop.
- Pictures in a reply come as large as the phone draws them, beside the conversation, so a message never waits behind one. Tap one for all of its pixels. One the connection cut off comes by itself once it's back. The ones you've seen are kept on the phone, so they're there at once the next time, without a connection too: 100 MB at most, for all sessions together, the least recently seen going first. A deleted session's go with it.
- On a slow connection the simulator's video and a page's pictures get coarser while they move, and sharp once they stop.
- **Pull requests and issues** ([github.md](github.md)) are in the same menu, and **GitHub** in a session's panels: read and comment, review the files line by line, see checks and their logs, merge, and start a session on one. They use the `gh` sign-in of the machine the project is on.
- **Suggested** ([suggested-tasks.md](suggested-tasks.md)), in the menu at the top of the sessions list, has the tasks agents have suggested on all your machines, the most important first once they're sorted. Tap one to read it, start it, ask about it or dismiss it; hold one to pick several. A dot on the menu says some came in since you last looked on the phone.
- **Signing in** ([sign-in.md](sign-in.md)) happens on the phone: the page opens there, and nothing opens in the Mac's browser. In a terminal opened from the phone, a command that goes by `BROWSER` (`gh`, `claude`, `codex`) prints its link instead of opening it; tap it, and a page that ends by calling the command back reaches it.
- **New sessions** start in a folder on any machine, with the model, mode, branch and start the desktop offers.
- **Settings** changes the settings of the machine you pick.

Left out: what's only for a desktop (keyboard shortcuts, app updates, windows) and themes made by agents; the phone has Cavvy's own.

### Needs you at the Mac

macOS asks for some permissions on its own screen, and only there: using apps, recording the screen, a folder it protects. Updating the Mac app is done there as well, and so is a page the agent uses in the Mac window's own browser.

## Notifications

A session that needs you, finishes or stops with an error shows a notification. When it wants to run a command or make a small edit, the notification says which, with **Allow once** and **Deny**: both ask for Face ID or your passcode on a locked phone. What's too long to read there whole is answered in the app. A Live Activity on the Lock Screen follows what's working.

The app hears of these itself; there's no push service. If a session is working when you leave the app or lock the phone, it stays connected until that session is done, or has waited half an hour for you. A connection that drops is made again meanwhile. iOS shows a banner for that long, with a button to stop it: swipe it up to put it away. Its ring only shows that work goes on, not how far it is. If the app is closed by force or updated while it stays connected, iOS calls that “Task failed”: the session itself goes on. Turn this off with **Settings → Stay connected**.

Otherwise iOS lets the app listen for about half a minute after you leave, then wakes it to look when it chooses to, at most every 15 minutes and often much less. Work that starts while the app is closed, from the Mac for example, can be told late. Open the app to see where things are.
