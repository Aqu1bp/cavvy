// Simulators agents left running (src/simulator/leftovers.ts): shut down once nothing uses them, and only then.
import { afterEach, expect, test } from "bun:test";
import { existsSync } from "fs";
import { join } from "path";
import { isolate } from "./helpers/isolate";

isolate();
const { Leftovers, parseProcesses, usedElsewhere } = await import("../src/simulator/leftovers");
const { cavvyHome } = await import("../src/config/paths");

const MIN = 60_000;
const ps = (...more: string[]) =>
    parseProcesses(
        [
            "  100     1 Fri Dec 25 16:07:44 2026     launchd_sim /Users/me/Library/Developer/CoreSimulator/Devices/AAAA/data/var/run/launchd_bootstrap.plist",
            "  101   100 Fri Dec 25 16:07:45 2026     /Users/me/Library/Developer/CoreSimulator/Devices/AAAA/data/Containers/Bundle/Application/X/App.app/App",
            "  300     1 Thu Dec  4 09:00:00 2026     /Applications/Xcode.app/Contents/MacOS/Xcode",
            ...more,
        ].join("\n"),
    );

const all: InstanceType<typeof Leftovers>[] = [];
afterEach(() => {
    for (const l of all.splice(0)) l.stop();
});

function setup() {
    const t = { now: 1_000_000_000, used: undefined as number | true | undefined, working: false, processes: ps(), shut: [] as string[], asked: 0, fails: false };
    const make = () => {
        const l = new Leftovers({
            used: () => t.used,
            working: (p) => t.working && p === "/p",
            shutdown: async (u) => {
                if (t.fails) throw new Error("busy");
                t.shut.push(u);
            },
            processes: async () => (t.asked++, t.processes),
            now: () => t.now,
            checkMs: 1e9,
        });
        all.push(l);
        return l;
    };
    /** A check a minute, for so long. */
    const pass = async (l: InstanceType<typeof Leftovers>, ms: number) => {
        for (const end = t.now + ms; t.now < end; ) {
            t.now += MIN;
            await l.check();
        }
    };
    return { t, make, pass };
}
const kept = () => existsSync(join(cavvyHome(), "simulator", "started.json"));

test("one an agent started is shut down after a quarter of an hour of nothing, and forgotten", async () => {
    const { t, make, pass } = setup();
    const l = make();
    await l.started("AAAA", "/p");
    t.used = t.now;
    t.asked = 0;
    // Looking costs nothing until it's nearly due.
    await pass(l, 9 * MIN);
    expect(t.asked).toBe(0);
    await pass(l, 5 * MIN);
    expect(t.shut).toEqual([]);
    await pass(l, 2 * MIN);
    expect(t.shut).toEqual(["AAAA"]);
    expect(kept()).toBe(false);
    await pass(l, 60 * MIN);
    expect(t.shut).toEqual(["AAAA"]);
});

test("use, a window on it and work in its project each start the quarter of an hour over", async () => {
    const { t, make, pass } = setup();
    const l = make();
    await l.started("AAAA", "/p");
    await pass(l, 14 * MIN);
    t.used = t.now;
    await pass(l, 14 * MIN);
    t.used = true;
    await pass(l, 60 * MIN);
    t.used = t.now;
    await pass(l, 14 * MIN);
    t.working = true;
    await pass(l, 60 * MIN);
    t.working = false;
    await pass(l, 14 * MIN);
    expect(t.shut).toEqual([]);
    await pass(l, 2 * MIN);
    expect(t.shut).toEqual(["AAAA"]);
});

test("one something else may be using stays, and for minutes after", async () => {
    const { t, make, pass } = setup();
    const l = make();
    await l.started("AAAA", "/p");
    t.processes = ps("  400     1 Fri Dec 25 16:30:00 2026     /Applications/Xcode.app/Contents/Applications/DeviceHub.app/Contents/MacOS/DeviceHub");
    await pass(l, 60 * MIN);
    t.processes = ps();
    await pass(l, 4 * MIN);
    expect(t.shut).toEqual([]);
    await pass(l, 15 * MIN);
    expect(t.shut).toEqual(["AAAA"]);
    // A build that ran in the last minutes only.
    t.shut = [];
    await l.started("AAAA", "/p");
    await pass(l, 13 * MIN);
    t.processes = ps("  400     1 Fri Dec 25 16:30:00 2026     /usr/bin/xcodebuild test -scheme App");
    await pass(l, MIN);
    t.processes = ps();
    await pass(l, 14 * MIN);
    expect(t.shut).toEqual([]);
    await pass(l, 2 * MIN);
    expect(t.shut).toEqual(["AAAA"]);
});

test("what counts as something else using it", () => {
    const line = (args: string, ppid = 1) => `  400  ${ppid} Fri Dec 25 16:30:00 2026     ${args}`;
    expect(usedElsewhere(ps(), "AAAA")).toBe(false);
    expect(usedElsewhere(ps(line("/bin/sh", 100), line("AAAA-helper", 100)), "AAAA")).toBe(false);
    expect(usedElsewhere(ps(line("/usr/bin/xcodebuild test -scheme App")), "AAAA")).toBe(true);
    expect(usedElsewhere(ps(line("node flutter_tools run -d AAAA")), "AAAA")).toBe(true);
    expect(usedElsewhere(ps(line("/Applications/Xcode15.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator")), "AAAA")).toBe(true);
    expect(usedElsewhere(ps(line("node flutter_tools run -d BBBB")), "AAAA")).toBe(false);
});

test("one started again since, by whoever, isn't an agent's any more", async () => {
    const { t, make, pass } = setup();
    const l = make();
    await l.started("AAAA", "/p");
    t.processes = parseProcesses("  900     1 Fri Dec 25 18:00:00 2026     launchd_sim /x/Devices/AAAA/data/var/run/launchd_bootstrap.plist");
    await pass(l, 60 * MIN);
    expect(t.shut).toEqual([]);
    expect(kept()).toBe(false);
});

test("one left when Cavvy restarted gets its quarter of an hour from then", async () => {
    const { t, make, pass } = setup();
    const first = make();
    await first.started("AAAA", "/p");
    first.stop();
    t.now += 60 * MIN;
    const l = make();
    await pass(l, 14 * MIN);
    expect(t.shut).toEqual([]);
    await pass(l, 3 * MIN);
    expect(t.shut).toEqual(["AAAA"]);
});

test("one that won't shut down is tried again later, not every minute", async () => {
    const { t, make, pass } = setup();
    const l = make();
    await l.started("AAAA", "/p");
    t.fails = true;
    t.asked = 0;
    await pass(l, 45 * MIN);
    expect(t.asked).toBeLessThanOrEqual(18);
    t.fails = false;
    await pass(l, 16 * MIN);
    expect(t.shut).toEqual(["AAAA"]);
});
