// The mode the composer names before there's a session is the one the session then starts in. It reads the default
// from settings.get, and for Home's folder from projects.inspect; the server decides the start in Runtime. A default
// of Bypass with Bypass not turned on used to read "Bypass" in the composer while the session ran in Manual; a
// project's own default wasn't shown at all; and Bypass allowed by the server's flag read as off on Home.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import type { GuiSettings, PermissionModeId, ProjectInfo, SessionSnapshot } from "../src/server/protocol";

const iso = isolate();
const { startServer } = await import("../src/server/server");
const { PERMISSION_MODES, modeAllowed } = await import("../src/permissions/modes");
const { gitArgv, gitEnv } = await import("../src/util/git");

const TOKEN = "default-mode-token-0123456789";
const settingsFile = join(iso.home, "settings.json");
let plain: Awaited<ReturnType<typeof startServer>>;
/** Started with --dangerously-skip-permissions. */
let flagged: Awaited<ReturnType<typeof startServer>>;

async function window(srv: { port: number }) {
    const ws = new WebSocket(`ws://127.0.0.1:${srv.port}/ws`, { protocols: ["cavvy.v1", `auth.${TOKEN}`] } as any);
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    let seq = 0;
    const replies = new Map<number, (m: any) => void>();
    ws.onmessage = (m) => {
        const msg = JSON.parse(String(m.data));
        if (msg.id) { replies.get(msg.id)?.(msg); replies.delete(msg.id); }
    };
    const call = async <T = any>(method: string, params: unknown): Promise<T> => {
        const id = ++seq;
        const msg = await new Promise<any>((r) => { replies.set(id, r); ws.send(JSON.stringify({ id, method, params })); });
        if (msg.error) throw new Error(`${method}: ${msg.error.message}`);
        return msg.result;
    };
    return { call, close: () => ws.close() };
}

beforeAll(async () => {
    mkdirSync(iso.home, { recursive: true });
    plain = await startServer({ token: TOKEN });
    flagged = await startServer({ token: TOKEN, allowBypass: true });
}, 30_000);

afterAll(async () => {
    await plain?.stop();
    await flagged?.stop();
    iso.cleanup();
});

/** What the composer shows on Home with nothing picked (Composer.tsx), and what a session made then starts in. */
async function shownAndStarted(srv: { port: number }, permissions: { defaultMode?: PermissionModeId; allowBypass?: boolean }) {
    writeFileSync(settingsFile, JSON.stringify({ permissions }));
    const w = await window(srv);
    try {
        const settings = await w.call<GuiSettings>("settings.get", {});
        // A folder of its own: nothing read for an earlier case is kept for it.
        const cwd = join(tempDir("cavvy-default-mode-"), "project");
        mkdirSync(cwd, { recursive: true });
        const snap = await w.call<SessionSnapshot>("session.create", { cwd });
        await w.call("session.close", { id: snap.state.id }).catch(() => undefined);
        return { shown: settings.defaultMode ?? "default", started: snap.state.mode };
    } finally {
        w.close();
    }
}

test("a default of Bypass that isn't turned on is shown as Manual, which is what the session starts in", async () => {
    expect(await shownAndStarted(plain, { defaultMode: "bypassPermissions" })).toEqual({ shown: "default", started: "default" });
    expect(await shownAndStarted(plain, { defaultMode: "bypassPermissions", allowBypass: false })).toEqual({ shown: "default", started: "default" });
});

test("turned on, in settings or by the flag, it's Bypass in both", async () => {
    expect(await shownAndStarted(plain, { defaultMode: "bypassPermissions", allowBypass: true })).toEqual({ shown: "bypassPermissions", started: "bypassPermissions" });
    expect(await shownAndStarted(flagged, { defaultMode: "bypassPermissions" })).toEqual({ shown: "bypassPermissions", started: "bypassPermissions" });
});

test("every default is shown as the session starts, whether or not Bypass is on", async () => {
    for (const allowBypass of [undefined, true]) {
        for (const defaultMode of [undefined, ...PERMISSION_MODES]) {
            const r = await shownAndStarted(plain, { defaultMode, allowBypass });
            expect([defaultMode, allowBypass, r.shown]).toEqual([defaultMode, allowBypass, r.started]);
            // Only Bypass is ever shown as another mode.
            if (defaultMode !== "bypassPermissions") expect(r.shown).toBe(defaultMode ?? "default");
        }
    }
});

test("turning Bypass off in Settings shows the default as Manual and keeps what the file says", async () => {
    writeFileSync(settingsFile, JSON.stringify({ permissions: { defaultMode: "bypassPermissions", allowBypass: true } }));
    const w = await window(plain);
    try {
        expect((await w.call<GuiSettings>("settings.update", { patch: { allowBypass: false } })).defaultMode).toBe("default");
        expect(JSON.parse(readFileSync(settingsFile, "utf-8")).permissions.defaultMode).toBe("bypassPermissions");
        expect((await w.call<GuiSettings>("settings.update", { patch: { allowBypass: true } })).defaultMode).toBe("bypassPermissions");
    } finally {
        w.close();
    }
});

test("modeAllowed changes only a Bypass that isn't on", () => {
    for (const m of PERMISSION_MODES) {
        expect(modeAllowed(m, true)).toBe(m);
        expect(modeAllowed(m, false)).toBe(m === "bypassPermissions" ? "default" : m);
    }
});

test("Bypass allowed by the flag the server was started with is allowed in its settings too, with no switch to turn", async () => {
    writeFileSync(settingsFile, JSON.stringify({}));
    const [p, f] = [await window(plain), await window(flagged)];
    try {
        const off = await p.call<GuiSettings>("settings.get", {});
        expect([off.allowBypass ?? false, off.bypassAlways ?? false]).toEqual([false, false]);
        const on = await f.call<GuiSettings>("settings.get", {});
        expect([on.allowBypass, on.bypassAlways]).toEqual([true, true]);
        // Nothing is saved for it.
        expect(JSON.parse(readFileSync(settingsFile, "utf-8"))).toEqual({});
        // The switch itself, where there is one, isn't hidden by being on.
        writeFileSync(settingsFile, JSON.stringify({ permissions: { allowBypass: true } }));
        const own = await p.call<GuiSettings>("settings.get", {});
        expect([own.allowBypass, own.bypassAlways ?? false]).toEqual([true, false]);
    } finally {
        p.close();
        f.close();
    }
});

/** A folder whose own settings file names a default mode. */
function projectWith(defaultMode: PermissionModeId): string {
    const cwd = join(tempDir("cavvy-project-mode-"), "project");
    mkdirSync(join(cwd, ".cavvy"), { recursive: true });
    writeFileSync(join(cwd, ".cavvy", "settings.json"), JSON.stringify({ permissions: { defaultMode } }));
    return cwd;
}

/**
 * What Home shows for `cwd` with nothing picked (projects.inspect's startMode), and what a session made there starts
 * in. `sent`: as the window sends it from Home, in a worktree of its own and asking for the mode shown (actions.ts send).
 */
async function homeShownAndStarted(w: Awaited<ReturnType<typeof window>>, cwd: string, sent = false) {
    const shown = (await w.call<ProjectInfo>("projects.inspect", { path: cwd })).startMode;
    const snap = await w.call<SessionSnapshot>("session.create", { cwd, ...(sent ? { mode: shown, worktree: { about: "try it" } } : {}) });
    await w.call("session.close", { id: snap.state.id }).catch(() => undefined);
    return { shown, started: snap.state.mode };
}

test("a trusted project's own default is what Home shows and what its session starts in", async () => {
    writeFileSync(settingsFile, JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }));
    const w = await window(plain);
    try {
        for (const mode of ["plan", "auto", "default"] as const) {
            const cwd = projectWith(mode);
            // Not trusted yet: only the user's own settings count, and no session starts.
            expect((await w.call<ProjectInfo>("projects.inspect", { path: cwd })).startMode).toBe("acceptEdits");
            await expect(w.call("session.create", { cwd })).rejects.toThrow(/Trust the folder/);
            expect((await w.call<ProjectInfo>("projects.trust", { path: cwd, trust: true })).startMode).toBe(mode);
            expect(await homeShownAndStarted(w, cwd)).toEqual({ shown: mode, started: mode });
        }
        // Opened without its configuration: the user's default, in both.
        const declined = projectWith("plan");
        expect((await w.call<ProjectInfo>("projects.trust", { path: declined, trust: false })).startMode).toBe("acceptEdits");
        expect(await homeShownAndStarted(w, declined)).toEqual({ shown: "acceptEdits", started: "acceptEdits" });
        // A project can't turn Bypass on, allowed or not: Manual in both.
        for (const allowBypass of [false, true]) {
            writeFileSync(settingsFile, JSON.stringify({ permissions: { allowBypass } }));
            const cwd = projectWith("bypassPermissions");
            await w.call("projects.trust", { path: cwd, trust: true });
            expect(await homeShownAndStarted(w, cwd)).toEqual({ shown: "default", started: "default" });
        }
        // The recent projects aren't each asked about.
        expect((await w.call<ProjectInfo[]>("projects.recent", {})).every((p) => p.startMode === undefined)).toBe(true);
    } finally {
        w.close();
    }
});

test("sent from Home into a worktree of its own, a session starts in the mode Home showed, not the committed file's", async () => {
    writeFileSync(settingsFile, JSON.stringify({}));
    const cwd = projectWith("plan");
    const git = (...args: string[]) => {
        const r = Bun.spawnSync(gitArgv(args), { cwd, env: gitEnv(), stdout: "pipe", stderr: "pipe" });
        if (r.exitCode) throw new Error(r.stderr.toString());
    };
    git("init", "-q", "-b", "main");
    git("config", "user.name", "Cavvy Test");
    git("config", "user.email", "test@example.invalid");
    git("config", "commit.gpgsign", "false");
    git("add", "-A");
    git("commit", "-q", "-m", "feat: plan by default");
    // Changed since, and not committed: the new worktree's own file still says Plan.
    writeFileSync(join(cwd, ".cavvy", "settings.json"), JSON.stringify({ permissions: { defaultMode: "acceptEdits" } }));
    const w = await window(plain);
    try {
        await w.call("projects.trust", { path: cwd, trust: true });
        expect(await homeShownAndStarted(w, cwd, true)).toEqual({ shown: "acceptEdits", started: "acceptEdits" });
        // Not asked for (an older window): the new checkout's own file decides, as before.
        const plain = await w.call<SessionSnapshot>("session.create", { cwd, worktree: { about: "not asked" } });
        expect(plain.state.mode).toBe("plan");
    } finally {
        w.close();
    }
});

test("Home's mode is its folder's, as last inspected; another folder's isn't", async () => {
    const { homeKey, homeShownMode, homeStartMode, setHomeInspected } = await import("../gui/src/state/home");
    const { setApp } = await import("../gui/src/state/app");
    setApp("homeCwd", "/work/one");
    setHomeInspected({ key: homeKey("/work/one", undefined), own: true, mode: "plan" });
    expect(homeStartMode()).toBe("plan");
    setApp("homeCwd", "/work/two");
    expect(homeStartMode()).toBeUndefined();
    // An older server doesn't say: the default from settings is shown, as before.
    setHomeInspected({ key: homeKey("/work/two", undefined), own: true });
    expect(homeStartMode()).toBeUndefined();
    // The same path on this computer, in a window on a server, is another folder.
    setHomeInspected({ key: homeKey("/work/two", undefined), own: true, mode: "bypassPermissions" });
    expect(homeKey("/work/two", "")).not.toBe(homeKey("/work/two", undefined));
    // What the composer names and a send asks for: the pick, else the folder's.
    setApp("homeMode", undefined);
    setHomeInspected({ key: homeKey("/work/two", undefined), own: true, mode: "plan" });
    expect(homeShownMode()).toBe("plan");
    setApp("homeMode", "acceptEdits");
    expect(homeShownMode()).toBe("acceptEdits");
    setApp("homeMode", undefined);
    // Not heard of yet (or an older server): no mode is asked for, and the machine's own default decides, as before.
    setHomeInspected(undefined);
    expect(homeShownMode()).toBeUndefined();
});

test("Bypass picked on Home, then turned off, is no longer Home's pick", async () => {
    const { homeModeOf } = await import("../gui/src/state/machines");
    const { setApp } = await import("../gui/src/state/app");
    setApp("settings", { allowBypass: true });
    setApp("homeMode", "bypassPermissions");
    expect(homeModeOf()).toBe("bypassPermissions");
    setApp("settings", "allowBypass", undefined);
    expect(homeModeOf()).toBeUndefined();
    // Any other pick stays.
    setApp("homeMode", "plan");
    expect(homeModeOf()).toBe("plan");
});
