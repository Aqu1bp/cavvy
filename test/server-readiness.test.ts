import { afterAll, expect, test } from "bun:test";
import type { ServerCheck } from "../src/server/protocol";
import { checkLines as inApps } from "../gui/src/lib/server-check";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const { checkLines: inTerminal } = await import("../src/servers/cli");
afterAll(() => iso.cleanup());

const agent = { id: "alpha", product: "Alpha", install: "Install alpha", installed: true };
const ready: ServerCheck = { running: true, current: true, clis: [agent], git: true, gh: { installed: true }, service: true, browser: true };
function terminal(check: ServerCheck) {
    return inTerminal("build", { ...check, memMb: 1000, clis: check.clis.map((a) => ({ ...a, signIn: "login" })) }, check);
}

test("server setup only asks about installed tools with a known login state", () => {
    for (const installed of [false, true]) for (const signedIn of [undefined, false, true]) for (const on of [undefined, false, true]) {
        const c = { ...ready, clis: [{ ...agent, installed, signedIn, on }] };
        const needed = !installed ? "No agent CLI" : signedIn === false ? "isn't signed in" : signedIn && on === false ? "off" : undefined;
        const desktop = inApps("build", c);
        const cli = terminal(c);
        if (needed) {
            expect(desktop).toHaveLength(1);
            expect(cli).toHaveLength(1);
            expect(desktop[0]).toContain(needed);
            expect(cli[0]).toContain(needed === "off" ? "isn't turned on" : needed);
        } else {
            expect(cli).toEqual([]);
            expect(desktop).toEqual([]);
        }
    }
});

test("all clients give one instruction per missing tool and agree on where to enable startup", () => {
    for (const [state, text] of [["missing", "Xcode"], ["unopened", "once"], ["no-simulator", "xcodebuild -downloadPlatform iOS"]] as const) {
        const c = { ...ready, xcode: state, git: false, gh: { installed: false, signedIn: false }, browser: false, service: false, bootHere: true as const };
        for (const lines of [inApps("build", c), terminal(c)]) {
            expect(lines).toHaveLength(5);
            for (const issue of ["git", "GitHub CLI", "Chrome", text, "cavvy servers boot build"]) expect(lines.filter((line) => line.includes(issue))).toHaveLength(1);
        }
        const there = { ...c, bootFix: "run-on-the-server" };
        for (const lines of [inApps("build", there), terminal(there)]) {
            expect(lines.join()).toContain("run-on-the-server");
            expect(lines.join()).not.toContain("cavvy servers boot");
        }
    }
});

test("named agents are checked separately, and login instructions reflect where the user is", () => {
    const c = { ...ready, clis: [{ ...agent, signedIn: false }, { ...agent, id: "beta", product: "Beta", signedIn: true, on: false }, { ...agent, installed: false }] };
    expect(inApps("build", c)).toEqual(["Alpha isn't signed in there: Settings → Providers.", "Beta is off there: Settings → Providers."]);
    expect(inApps("build", c, "phone")).toEqual(["Alpha isn't signed in there.", "Beta is off there."]);
    expect(terminal(c)).toEqual(["Alpha isn't signed in there: cavvy servers login build", "Beta isn't turned on there: cavvy servers login build"]);
});

test("missing agents are distinct from one installed CLI with a missing login", () => {
    const off = { ...agent, installed: false };
    const codex = { ...off, id: "codex", product: "Codex", install: "Install Codex" };
    const none = { ...ready, clis: [off, codex] };
    expect(terminal(none).slice(1)).toEqual(["  Install Codex"]);
    expect(inApps("build", none, "phone")).toEqual(["No agent CLI there. API keys work without one."]);
    const some = { ...ready, clis: [agent, codex] };
    expect(terminal(some)).toEqual([]);
    expect(inApps("build", some)).toEqual([]);
    for (const render of [terminal, (c: ServerCheck) => inApps("build", c)]) {
        expect(render({ ...ready, service: false })).toHaveLength(1);
        expect(render({ ...ready, service: true, bootHere: true })).toEqual([]);
        expect(render({ ...ready, gh: { installed: true, signedIn: false } })[0]).toContain("isn't signed in");
    }
});
