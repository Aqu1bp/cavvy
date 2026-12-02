// The mode the composer names before there's a session is the one the session then starts in. It reads the default
// from settings.get; the server decides the start in Runtime. A default of Bypass with Bypass not turned on used to
// read "Bypass" in the composer while the session ran in Manual.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { isolate, tempDir } from "./helpers/isolate";
import type { GuiSettings, PermissionModeId, SessionSnapshot } from "../src/server/protocol";

const iso = isolate();
const { startServer } = await import("../src/server/server");
const { PERMISSION_MODES, modeAllowed } = await import("../src/permissions/modes");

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

test("Bypass picked on Home, then turned off, is no longer Home's pick", async () => {
    const { homeModeOf, setApp } = await import("../gui/src/state/app");
    setApp("settings", { allowBypass: true });
    setApp("homeMode", "bypassPermissions");
    expect(homeModeOf()).toBe("bypassPermissions");
    setApp("settings", "allowBypass", undefined);
    expect(homeModeOf()).toBeUndefined();
    // Any other pick stays.
    setApp("homeMode", "plan");
    expect(homeModeOf()).toBe("plan");
});
