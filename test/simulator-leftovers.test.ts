// Simulators agents left running (src/simulator/leftovers.ts): shut down once nothing uses them, and only then.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate } from "./helpers/isolate";

isolate();
const { Leftovers, parseProcesses, usedElsewhere } = await import("../src/simulator/leftovers");
const { cavvyHome } = await import("../src/config/paths");

const MIN = 60_000;
/** When the device below was asked for: its launchd started the second after. */
const BOOT = Date.UTC(2026, 11, 25, 16, 7, 43, 500);
const me = `  ${process.pid}     1 Fri Dec 25 16:00:00 2026     cavvy serve`;
const ps = (...more: string[]) =>
    parseProcesses(
        [
            "  100     1 Fri Dec 25 16:07:44 2026     launchd_sim /Users/me/Library/Developer/CoreSimulator/Devices/AAAA/data/var/run/launchd_bootstrap.plist",
            "  101   100 Fri Dec 25 16:07:45 2026     /Users/me/Library/Developer/CoreSimulator/Devices/AAAA/data/Containers/Bundle/Application/X/App.app/App",
            "  300     1 Thu Dec  4 09:00:00 2026     /Applications/Xcode.app/Contents/MacOS/Xcode",
            me,
            ...more,
        ].join("\n"),
    );

const all: InstanceType<typeof Leftovers>[] = [];
afterEach(() => {
    for (const l of all.splice(0)) l.stop();
});

function setup() {
    const t = { now: 1_000_000_000, used: undefined as number | true | undefined, working: false as boolean, worked: undefined as number | undefined, processes: ps(), shut: [] as string[], asked: 0, fails: false };
    const make = () => {
        const l = new Leftovers({
            used: () => t.used,
            worked: (u, p) => (p !== "/p" || u !== "AAAA" ? undefined : t.working || t.worked),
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
    await l.started("AAAA", "/p", BOOT);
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
    await l.started("AAAA", "/p", BOOT);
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
    // Work that began and ended between two checks.
    t.worked = t.now;
    await pass(l, 14 * MIN);
    expect(t.shut).toEqual([]);
    await pass(l, 2 * MIN);
    expect(t.shut).toEqual(["AAAA"]);
});

test("one something else may be using stays, and for minutes after", async () => {
    const { t, make, pass } = setup();
    const l = make();
    await l.started("AAAA", "/p", BOOT);
    t.processes = ps("  400     1 Fri Dec 25 16:30:00 2026     /Applications/Xcode.app/Contents/Applications/DeviceHub.app/Contents/MacOS/DeviceHub");
    await pass(l, 60 * MIN);
    t.processes = ps();
    await pass(l, 4 * MIN);
    expect(t.shut).toEqual([]);
    await pass(l, 15 * MIN);
    expect(t.shut).toEqual(["AAAA"]);
    // A build that ran in the last minutes only.
    t.shut = [];
    await l.started("AAAA", "/p", BOOT);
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
    expect(usedElsewhere(ps(line("/Applications/Old Xcode-15.app/Contents/Developer/Applications/Simulator.app/Contents/MacOS/Simulator -NSx")), "AAAA")).toBe(true);
    expect(usedElsewhere(ps(line("/Applications/Xcode.app/Contents/Developer/usr/bin/simctl io booted recordVideo a.mov")), "AAAA")).toBe(true);
    expect(usedElsewhere(ps(line("node /p/node_modules/.bin/expo start --ios")), "AAAA")).toBe(true);
    expect(usedElsewhere(ps(line("java -classpath /Users/me/.maestro/lib/maestro/cli.jar maestro.cli.AppKt test flow.yaml")), "AAAA")).toBe(true);
    expect(usedElsewhere(ps(line("/Library/Developer/PrivateFrameworks/CoreSimulator.framework/Versions/A/Resources/bin/simctl list devices -j")), "AAAA")).toBe(false);
    expect(usedElsewhere(ps(line("xcrun simctl help")), "AAAA")).toBe(false);
    // An agent CLI's arguments hold its instructions.
    expect(usedElsewhere(ps(line("/Users/me/.local/bin/claude -p --append-system-prompt Use the simulator tools, not xcrun simctl or /Applications/Simulator.app/Contents/MacOS/Simulator")), "AAAA")).toBe(false);
    expect(usedElsewhere(ps(line("vim notes-BBBB.md"), line("/usr/sbin/cfprefsd agent")), "AAAA")).toBe(false);
});

test("one started again since, by whoever, isn't an agent's any more", async () => {
    const { t, make, pass } = setup();
    const l = make();
    await l.started("AAAA", "/p", BOOT);
    t.processes = parseProcesses(me + "\n  900     1 Fri Dec 25 18:00:00 2026     launchd_sim /x/Devices/AAAA/data/var/run/launchd_bootstrap.plist");
    await pass(l, 60 * MIN);
    expect(t.shut).toEqual([]);
    expect(kept()).toBe(false);
});

test("one left when Cavvy restarted gets its quarter of an hour from then", async () => {
    const { t, make, pass } = setup();
    const first = make();
    await first.started("AAAA", "/p", BOOT);
    first.stop();
    t.now += 60 * MIN;
    // The same process stands in for the next Cavvy: its earlier self is gone from the table.
    t.processes = parseProcesses(["  100     1 Fri Dec 25 16:07:44 2026     launchd_sim /x/Devices/AAAA/data/var/run/launchd_bootstrap.plist", me.replace("16:00:00", "17:30:00")].join("\n"));
    const l = make();
    await Bun.sleep(5);
    await pass(l, 14 * MIN);
    expect(t.shut).toEqual([]);
    await pass(l, 3 * MIN);
    expect(t.shut).toEqual(["AAAA"]);
});

test("one that was starting already when the agent asked isn't an agent's", async () => {
    const { t, make, pass } = setup();
    const l = make();
    await l.started("AAAA", "/p", BOOT + 3000);
    expect(kept()).toBe(false);
    await pass(l, 60 * MIN);
    expect(t.shut).toEqual([]);
});

test("another Cavvy sharing the folder leaves it alone while the one that started it runs", async () => {
    const { t, make, pass } = setup();
    const entry = (udid: string, owner: string) => ({ udid, project: "/p", pid: 100, since: "Fri Dec 25 16:07:44 2026", owner });
    const file = join(cavvyHome(), "simulator", "started.json");
    mkdirSync(join(cavvyHome(), "simulator"), { recursive: true });
    writeFileSync(file, JSON.stringify([entry("AAAA", "777 Fri Dec 25 15:00:00 2026")]));
    t.processes = ps("  777     1 Fri Dec 25 15:00:00 2026     cavvy serve");
    const l = make();
    await pass(l, 60 * MIN);
    expect(t.shut).toEqual([]);
    // It keeps the other's entry when it writes its own, and when its own goes.
    t.processes = ps("  777     1 Fri Dec 25 15:00:00 2026     cavvy serve", "  500     1 Fri Dec 25 16:07:44 2026     launchd_sim /x/Devices/BBBB/data/var/run/launchd_bootstrap.plist");
    await l.started("BBBB", "/q", BOOT);
    expect(JSON.parse(readFileSync(file, "utf-8")).map((s: { udid: string }) => s.udid)).toEqual(["AAAA", "BBBB"]);
    await pass(l, 17 * MIN);
    expect(t.shut).toEqual(["BBBB"]);
    expect(JSON.parse(readFileSync(file, "utf-8")).map((s: { udid: string }) => s.udid)).toEqual(["AAAA"]);
    // The other is gone: the next Cavvy to start takes it over.
    t.processes = ps();
    const next = make();
    await Bun.sleep(5);
    await pass(next, 17 * MIN);
    expect(t.shut).toEqual(["BBBB", "AAAA"]);
    expect(existsSync(file)).toBe(false);
});

test("one that won't shut down is tried again later, not every minute", async () => {
    const { t, make, pass } = setup();
    const l = make();
    await l.started("AAAA", "/p", BOOT);
    t.fails = true;
    t.asked = 0;
    await pass(l, 45 * MIN);
    expect(t.asked).toBeLessThanOrEqual(18);
    t.fails = false;
    await pass(l, 16 * MIN);
    expect(t.shut).toEqual(["AAAA"]);
});
