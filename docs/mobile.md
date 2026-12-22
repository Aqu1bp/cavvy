# iPhone app

Your sessions on your Mac and your servers, on your iPhone, from anywhere. It's another Cavvy window: what the desktop app's window does with a session, it does too. It isn't in the App Store yet; [mobile/app](../mobile/app/README.md) says how to build it.

## Connecting

In the desktop app, open **Settings → Phone** and scan the code with the iPhone app. A code lets in one phone, and is good for two minutes and only while that page is open.

The servers your Mac is connected to come along: each is told about the phone over the Mac's own SSH connection, and from then on the phone reaches it directly. The Mac can be asleep or off, and the servers' sessions still work. A server you add later is told when the Mac connects to it, and one can be added from the phone as well.

There's no account and nothing to set up on your network. Phone and machine find each other by their keys over [iroh](https://iroh.computer), and connect directly where the networks between them let them. Where they don't, iroh's public relays pass the traffic on. It's encrypted between the phone and the machine, so a relay can't read it, but it does see that the two are talking and from which addresses.

A machine that can't be reached says **Offline**, and its sessions stay listed as they were last heard.

## What a phone may do

Anything you can at that machine: it runs commands as you. So only add a phone that's yours and has a passcode. Its key is in its Keychain and never leaves it.

**Settings → Phone → Remove** cuts a phone off at once, on the Mac and on the servers that Mac told about it. On a server it's out for every computer that told that server about it.

- A server that can't be reached as you remove a phone still lets it in until that Mac next connects to it. If you took the server out of Cavvy before that, add it again under the same name: the phone is then removed as it connects.
- When the Mac is signed out of a server and the server can't save its list of phones, `cavvy servers` says so and the app doesn't.

A machine listens for phones only while a code is showing or it has a phone, and answers only the keys on its list.

## Using it

- **Sessions** lists every machine's. Filter by what needs you, what's working or what's finished; swipe a row to pin, snooze or archive it, and hold it for the rest.
- **A session** has the conversation, approvals, questions, plans, the queue, steering and Stop as on the desktop. The panels button opens its changes, files, terminal, browser, simulator, side chats and background work.
- **The browser** is the one on the machine the session runs on, as in the desktop's pane: what you open there, the agent can see. A page can be shown at the phone's width or a desktop's (one also open in the Mac's window keeps that window's), and **Open on this iPhone** opens it in Safari.
- **The simulator** needs a Mac with Xcode, as on the desktop.
- **New sessions** start in a folder on any machine, with the model, mode and branch the desktop offers.
- **Settings** changes the settings of the machine you pick.

Left out: what's only for a desktop (keyboard shortcuts, app updates, windows) and themes made by agents; the phone has Cavvy's own.

## Notifications

A session that needs you, finishes or stops with an error shows a notification. A Live Activity on the Lock Screen follows what's working, and an approval can be answered there.

The app hears of these itself; there's no push service. iOS lets it listen for a little while after you leave it, then wakes it to look when it chooses to, at most every 15 minutes and often much less. So with the phone in your pocket, a notification can be late. Open the app to see where things are.
