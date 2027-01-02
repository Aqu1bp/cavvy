// What a Cavvy can be asked that the phone never asks, each with why. test/mobile-parity.test.ts fails for a method
// that's neither here nor asked, so something new on the desktop is either on the phone too or left out on purpose.

const LENDS = "a Mac lends its server this; a phone lends nothing";
const BETWEEN = "one Cavvy asks another";
const PHONES = "the page on a Mac that lets phones in";
const UNASKED = "no window asks it either";
const PICTURES = "asked by Swift, on the pictures' own socket (App/Stream.swift)";
const TEAM = "a phone starts a team with /orchestrate and writes to its lead; the whole team is paused on a computer";

export const NOT_ON_PHONE: Record<string, string> = {
    "offers.session": LENDS, "offers.asking": LENDS, "offers.moveBrowser": LENDS,
    "orchestrate.places": TEAM, "orchestrate.start": TEAM, "orchestrate.control": TEAM,
    "team.place": BETWEEN, "team.repo": BETWEEN, "team.start": BETWEEN, "team.sync": BETWEEN,
    "sync.files": BETWEEN, "sync.apply": BETWEEN, "sync.state": BETWEEN,
    "peers.read": BETWEEN, "peers.send": BETWEEN, "peers.start": BETWEEN,
    "phones.state": PHONES, "phones.showCode": PHONES, "phones.hideCode": PHONES, "phones.remove": PHONES,
    "phones.allow": BETWEEN, "phones.leave": BETWEEN,
    "servers.copy": UNASKED, "servers.disconnect": UNASKED, "servers.stop": UNASKED,
    "servers.setSshRelay": "only the computer making the SSH connection can enable its relay",
    "server.lag": UNASKED, "server.memory": UNASKED, "server.unsaved": "asked before the desktop app quits",
    "mcp.callback": "a sign-in's page comes back to the machine that asked",
    "browser.watch": PICTURES, "browser.unwatch": PICTURES, "browser.ack": PICTURES, "browser.typing": PICTURES, "browser.input": PICTURES,
    "simulator.watch": PICTURES, "simulator.unwatch": PICTURES, "simulator.ack": PICTURES, "simulator.input": PICTURES,
    "themes.remove": "the phone has its own themes", "keybindings.create": "there's no keyboard to bind",
    "app.update.start": "only the desktop installs a desktop update",
    "projects.suggested": "the desktop setup screen suggests folders on this computer",
    "projects.forget": UNASKED, "fs.files": "the phone lists a folder at a time",
};
