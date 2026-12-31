import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";

// Isolate from the real ~/.cavvy before loading anything that reads paths.
const prevCavvyHome = process.env.CAVVY_HOME;
const CAVVY_HOME = mkdtempSync(join(tmpdir(), "cavvy-test-"));
process.env.CAVVY_HOME = CAVVY_HOME;

const modes = await import("../src/permissions/modes");
const { parseMode, nextMode, PERMISSION_MODES, MODE_INFO, modeOn, modesFor } = modes;
const { AGENT_CLIS } = await import("../src/backends/defs");

afterAll(() => {
    if (prevCavvyHome === undefined) delete process.env.CAVVY_HOME;
    else process.env.CAVVY_HOME = prevCavvyHome;
    rmSync(CAVVY_HOME, { recursive: true, force: true });
});

describe("parseMode", () => {
    test.each([
        ["default", "default"],
        ["manual", "default"],
        ["Normal", "default"],
        ["ASK", "default"],
        ["acceptEdits", "acceptEdits"],
        ["accept-edits", "acceptEdits"],
        ["accept_edits", "acceptEdits"],
        ["accept", "acceptEdits"],
        ["edits", "acceptEdits"],
        ["plan", "plan"],
        ["plan-mode", "plan"],
        ["auto", "auto"],
        ["Auto Mode", "auto"],
        ["bypass", "bypassPermissions"],
        ["bypassPermissions", "bypassPermissions"],
        ["yolo", "bypassPermissions"],
        ["--dangerously-skip-permissions", "bypassPermissions"],
    ] as const)("%p -> %p", (s, mode) => {
        expect(parseMode(s)).toBe(mode);
    });

    test.each([undefined, "", "nope", "bypass-all", "123"])("%p -> undefined", (s) => {
        expect(parseMode(s)).toBeUndefined();
    });

    test("every canonical mode name round-trips", () => {
        for (const m of PERMISSION_MODES) expect(parseMode(m)).toBe(m);
    });
});

describe("a CLI without a reviewer has no Auto", () => {
    test("as its definition says, for every CLI", () => {
        for (const cli of AGENT_CLIS) expect([cli.id, modesFor(cli.id).includes("auto")]).toEqual([cli.id, cli.caps.autoReviewer]);
        expect(modesFor(undefined)).toEqual(PERMISSION_MODES);
        expect(modesFor("anthropic")).toEqual(PERMISSION_MODES);
    });

    test("Auto runs as Accept edits there, and Shift+Tab passes it by", () => {
        expect(modeOn("auto", "opencode")).toBe("acceptEdits");
        expect(modeOn("auto", "opencode@work")).toBe("acceptEdits");
        expect(modeOn("auto", "claude-code")).toBe("auto");
        for (const m of PERMISSION_MODES) if (m !== "auto") expect(modeOn(m, "opencode")).toBe(m);
        expect(nextMode("plan", false, "opencode")).toBe("default");
        expect(nextMode("plan", true, "opencode")).toBe("bypassPermissions");
    });
});

describe("nextMode", () => {
    test("cycles default -> acceptEdits -> plan -> auto -> default without bypass", () => {
        expect(nextMode("default", false)).toBe("acceptEdits");
        expect(nextMode("acceptEdits", false)).toBe("plan");
        expect(nextMode("plan", false)).toBe("auto");
        expect(nextMode("auto", false)).toBe("default");
    });

    test("includes bypassPermissions only when allowed", () => {
        expect(nextMode("auto", true)).toBe("bypassPermissions");
        expect(nextMode("bypassPermissions", true)).toBe("default");
    });

    test("leaving bypass when it is not allowed goes back to default", () => {
        expect(nextMode("bypassPermissions", false)).toBe("default");
    });

    test("never reaches bypass when not allowed", () => {
        let m = nextMode("default", false);
        for (let i = 0; i < 10; i++, m = nextMode(m, false)) expect(m).not.toBe("bypassPermissions");
    });
});

test("every mode has display info", () => {
    expect(PERMISSION_MODES).toEqual(["default", "acceptEdits", "plan", "auto", "bypassPermissions"]);
    for (const m of PERMISSION_MODES) expect(MODE_INFO[m].label.length).toBeGreaterThan(0);
});

describe("the mode sessions start in", () => {
    const { defaultMode, startMode } = modes;
    test("here: Manual, or what settings say; a project can't turn Bypass on", () => {
        expect(defaultMode({}, CAVVY_HOME, false, false)).toEqual({ mode: "default", ignoredBypass: false });
        expect(defaultMode({ permissions: { defaultMode: "auto" } }, CAVVY_HOME, false, false)).toEqual({ mode: "auto", ignoredBypass: false });
        expect(defaultMode({ permissions: { defaultMode: "bypassPermissions" } }, CAVVY_HOME, false, false)).toEqual({ mode: "default", ignoredBypass: true });
        expect(defaultMode({ permissions: { defaultMode: "bypassPermissions" } }, CAVVY_HOME, true, false)).toEqual({ mode: "bypassPermissions", ignoredBypass: false });
    });

    test("on one of the user's servers: Bypass, unless its settings name another", () => {
        expect(defaultMode({}, CAVVY_HOME, false, true)).toEqual({ mode: "bypassPermissions", ignoredBypass: false });
        expect(defaultMode({ permissions: {} }, CAVVY_HOME, false, true).mode).toBe("bypassPermissions");
        expect(defaultMode({ permissions: { defaultMode: "default" } }, CAVVY_HOME, false, true).mode).toBe("default");
        expect(defaultMode({ permissions: { defaultMode: "auto" } }, CAVVY_HOME, false, true).mode).toBe("auto");
        expect(defaultMode({ permissions: { defaultMode: "bypassPermissions" } }, CAVVY_HOME, false, true)).toEqual({ mode: "bypassPermissions", ignoredBypass: false });
    });

    test("a mode asked for wins everywhere", () => {
        expect(startMode("plan", {}, CAVVY_HOME, false, true).mode).toBe("plan");
        expect(startMode("default", {}, CAVVY_HOME, false, true).mode).toBe("default");
        expect(startMode(undefined, {}, CAVVY_HOME, false, true).mode).toBe("bypassPermissions");
        expect(startMode(undefined, {}, CAVVY_HOME, false, false).mode).toBe("default");
    });

    test("a Cavvy is a server's when the program that runs is the one in the server's own install, however it's reached", async () => {
        const { inServerInstall } = await import("../src/servers/role");
        const { mkdirSync, realpathSync, symlinkSync, writeFileSync } = await import("fs");
        const home = realpathSync(CAVVY_HOME);
        const server = join(home, ".cavvy", "server");
        mkdirSync(join(server, "builds", "0123456789ab"), { recursive: true });
        const program = join(server, "builds", "0123456789ab", "cavvy");
        writeFileSync(program, "");
        symlinkSync(join("builds", "0123456789ab"), join(server, "current"));
        expect(inServerInstall(program, home)).toBe(true);
        // As the service starts it, and through a link of the user's own.
        expect(inServerInstall(join(server, "current", "cavvy"), home)).toBe(true);
        symlinkSync(program, join(home, "cavvy-link"));
        expect(inServerInstall(join(home, "cavvy-link"), home)).toBe(true);
        // Anything else isn't: a program elsewhere, a file beside the builds, one that isn't there, a link out of them.
        writeFileSync(join(home, "cavvy"), "");
        expect(inServerInstall(join(home, "cavvy"), home)).toBe(false);
        writeFileSync(join(server, "is-server"), "");
        expect(inServerInstall(join(server, "is-server"), home)).toBe(false);
        expect(inServerInstall(join(server, "builds", "nope", "cavvy"), home)).toBe(false);
        symlinkSync(join(home, "cavvy"), join(server, "builds", "0123456789ab", "out"));
        expect(inServerInstall(join(server, "builds", "0123456789ab", "out"), home)).toBe(false);
        // No install at all, as on the user's own computer.
        expect(inServerInstall(program, join(home, "elsewhere"))).toBe(false);
        // Nor a link standing in for the install's folders, naming somewhere the user's own Cavvy is.
        const other = join(home, "other");
        mkdirSync(join(other, "apps"), { recursive: true });
        writeFileSync(join(other, "apps", "cavvy"), "");
        for (const [link, target, prog] of [
            [join(other, ".cavvy", "server", "builds"), join(other, "apps"), join(other, "apps", "cavvy")],
            [join(home, "linked", ".cavvy", "server"), join(home, ".cavvy", "server"), program],
            [join(home, "whole", ".cavvy"), join(home, ".cavvy"), program],
        ] as const) {
            const base = link.split("/.cavvy")[0]!;
            mkdirSync(join(link, ".."), { recursive: true });
            symlinkSync(target, link);
            expect([link, inServerInstall(prog, base)]).toEqual([link, false]);
        }
        // A home that is itself reached through a link is still a home.
        symlinkSync(home, join(home, "..", `home-link-${process.pid}`));
        expect(inServerInstall(program, join(home, "..", `home-link-${process.pid}`))).toBe(true);
        rmSync(join(home, "..", `home-link-${process.pid}`), { force: true });
        // This test runs from source with nothing standing in for a server's program: not a server.
        const { onServer, forgetServerRole } = await import("../src/servers/role");
        forgetServerRole();
        expect(onServer()).toBe(false);
        expect(defaultMode({}, CAVVY_HOME).mode).toBe("default");
        rmSync(join(home, ".cavvy"), { recursive: true, force: true });
    });

    // A Bun before 1.4 doesn't say whether it's a compiled program: there it goes by its name.
    test.skipIf((Bun.isStandaloneExecutable as boolean | undefined) === undefined)("run from source, the pretend server's program counts whatever Bun is named: the app's own is named cavvy", async () => {
        const { constants, copyFileSync, mkdirSync, realpathSync, writeFileSync } = await import("fs");
        const home = join(realpathSync(CAVVY_HOME), "named");
        const build = join(home, ".cavvy", "server", "builds", "0123456789ab");
        mkdirSync(build, { recursive: true });
        const program = join(build, "cavvy");
        writeFileSync(program, "");
        // A copy, not a link: process.execPath is the file a link leads to.
        const bun = join(home, "cavvy");
        copyFileSync(process.execPath, bun, constants.COPYFILE_FICLONE);
        const role = join(import.meta.dir, "..", "src", "servers", "role.ts");
        const asked = (env: Record<string, string>) => {
            const r = Bun.spawnSync([bun, "--no-env-file", "-e", `console.log(process.execPath, (await import(${JSON.stringify(role)})).onServer())`], { env: { HOME: home, BUN_BE_BUN: "1", ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
            return r.stdout.toString().trim() || r.stderr.toString();
        };
        expect(asked({ CAVVY_SERVER_PROGRAM: program })).toBe(`${bun} true`);
        expect(asked({})).toBe(`${bun} false`);
        rmSync(home, { recursive: true, force: true });
    });

    // Built as a server's program is (src/servers/build.ts), bytecode included: what a module knows of itself differs there.
    // The app's own Bun, being a compiled program itself, can't compile one.
    test.skipIf(!/[/\\]bun$/.test(process.execPath))("compiled, it's a server's only from a server's install, whatever it's named and whatever the environment says", async () => {
        const { copyFileSync, mkdirSync, realpathSync, writeFileSync } = await import("fs");
        const home = join(realpathSync(CAVVY_HOME), "compiled");
        const build = join(home, ".cavvy", "server", "builds", "0123456789ab");
        mkdirSync(build, { recursive: true });
        const entry = join(home, "entry.ts");
        writeFileSync(entry, `import { onServer } from ${JSON.stringify(join(import.meta.dir, "..", "src", "servers", "role.ts"))};\nconsole.log(onServer());\n`);
        const installed = join(build, "cavvy");
        const made = Bun.spawnSync([process.execPath, "build", "--compile", "--minify", "--bytecode", "--outfile", installed, entry], { cwd: home, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
        expect([made.exitCode, made.exitCode ? made.stderr.toString() : ""]).toEqual([0, ""]);
        const asked = (program: string, env: Record<string, string> = {}) => Bun.spawnSync([program], { env: { HOME: home, ...env }, stdin: "ignore", stdout: "pipe", stderr: "ignore" }).stdout.toString().trim();
        expect(asked(installed)).toBe("true");
        // The user's own copy, outside the install: not even when told it stands for the installed one.
        const own = join(home, "cavvy");
        copyFileSync(installed, own);
        expect(asked(own)).toBe("false");
        expect(asked(own, { CAVVY_SERVER_PROGRAM: installed })).toBe("false");
        rmSync(home, { recursive: true, force: true });
    });
});

test("the server, clients and terminal share the same mode choices and bypass gate", async () => {
    const { canEnterMode, modeAllowed } = modes;
    const { modeStyle } = await import("../src/ui/mode-style");
    const { MODE_LABELS } = await import("../src/server/protocol");
    const menu = await import("../gui/src/lib/permission-modes");
    expect(Object.keys(MODE_LABELS)).toEqual([...PERMISSION_MODES]);
    for (const from of PERMISSION_MODES) {
        expect(modeStyle[from]).toMatchObject(MODE_INFO[from]);
        expect(typeof modeStyle[from].color("test")).toBe("string");
        for (const allow of [false, true]) {
            expect(menu.nextMode(from, allow)).toBe(nextMode(from, allow));
            const rows = menu.permissionModes(allow);
            for (const to of PERMISSION_MODES) {
                let reads = 0;
                const allowed = canEnterMode(from, to, () => { reads++; return allow; });
                const entering = to === "bypassPermissions" && from !== to;
                expect(reads).toBe(Number(entering));
                expect(allowed).toBe(!entering || allow);
                const row = rows.find((r) => r.id === to)!;
                expect(row.name).toBe(MODE_LABELS[to].label);
                expect(!row.off).toBe(modeAllowed(to, allow) === to);
            }
        }
    }
});
