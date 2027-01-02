import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { vocabulary } from "../src/transcript/dictation";
import { speechOptions } from "../src/transcript/speech";

// Exercise the real main-process handlers. Isolate the OS and Electron per
// test so no global mock, shortcut, microphone or user profile is involved.
const source = readFileSync(new URL("../desktop-electron/src/dictation.ts", import.meta.url), "utf8")
    .replace(/^import .*;\n/gm, "").replace(/^export /gm, "");
const js = new Bun.Transpiler({ loader: "ts" }).transformSync(source);
const origin = "cavvy://app";
const options = { language: "auto", compact: false, quiet: false };

function desktop() {
    const messages: unknown[] = [], sharing: (string | undefined)[] = [];
    const handlers: Record<string, Function> = {};
    const register = (name: string, f: Function) => { handlers[name] = f; };
    let check!: Function, request!: Function, shortcut: (() => void) | undefined;
    const gui = {
        mainFrame: {}, isDestroyed: () => false,
        send: (...data: unknown[]) => messages.push(data),
        session: {
            setPermissionCheckHandler(f: Function) { check = f; },
            setPermissionRequestHandler(f: Function) { request = f; },
        },
    };
    const event = { sender: gui, senderFrame: gui.mainFrame };
    const state = { hidden: false, locked: false, shortcutAvailable: true, shown: 0, started: 0, finished: 0 };
    const win = { webContents: gui, isMinimized: () => false, isVisible: () => !state.hidden, isFocused: () => true };
    const ready = Promise.withResolvers<void>(), checking = Promise.withResolvers<void>();
    const done = Promise.withResolvers<string>();
    const dependencies = {
        process: { platform: "darwin", arch: "arm64" }, app: { getPath: () => "/profile" },
        join, isAbsolute, readFile: async () => JSON.stringify("/models"), lstat: async () => ({ isFile: () => true }),
        vocabulary, speechOptions, ipcMain: { on: register, handle: register },
        globalShortcut: {
            register(key: string, f: () => void) {
                expect(key).toBe("CommandOrControl+Alt+Shift+D");
                if (state.shortcutAvailable) shortcut = f;
                return state.shortcutAvailable;
            },
            unregister() { shortcut = undefined; },
        },
        SpeechKit: class {
            async verify() { checking.resolve(); await ready.promise; return { executable: "/verified" }; }
        },
        recognize() {
            state.started++;
            return { done: done.promise, write: () => true, finish() { state.finished++; } };
        },
    };
    const bridge = new Function(...Object.keys(dependencies),
        js + "\nreturn { speechBridge, speechPermissions, speechServer, abandonSpeech }")(...Object.values(dependencies));
    bridge.speechBridge(() => win, (e: typeof event) => e.sender === gui, () => state.shown++, () => state.locked);
    bridge.speechPermissions(win, origin);
    bridge.speechServer((folder?: string) => sharing.push(folder));
    const call = (name: string, ...args: unknown[]) => handlers["speech_" + name]!(event, ...args);
    const media = (types = ["audio"], top = true) => {
        const details = { isMainFrame: top, requestingUrl: origin + "/", mediaType: types[0], mediaTypes: types };
        let allowed: boolean | undefined;
        request(gui, "media", (ok: boolean) => { allowed = ok; }, details);
        return [check(gui, "media", origin, details), allowed];
    };
    return { ready, checking, call, state, media, messages, sharing, done, event,
        press: () => shortcut?.(), lock: () => { state.locked = true; bridge.abandonSpeech(true); } };
}

test("opening a draft by shortcut never starts audio, including when registration was refused", async () => {
    const { call, state, press, media, messages } = desktop();
    state.shortcutAvailable = false;
    expect((await call("configure", "shortcut", true)).shortcut).toBe(false);
    press();
    expect(state.shown).toBe(0);
    state.shortcutAvailable = true;
    expect((await call("configure", "shortcut", true)).shortcut).toBe(true);
    press();
    expect(messages).toEqual([["speech_open"]]);
    expect((await call("configure", "shortcut", false)).shortcut).toBe(false);
    press();
    expect(state.shown).toBe(1);
    expect(state.started).toBe(0);
    expect(media()).toEqual([false, false]);
});

test("an active verified recording grants only audio to its window and closes access at Stop", async () => {
    const { ready, checking, call, media, state, event } = desktop();
    const opening = call("start", "first", "microphone", options);
    await checking.promise;
    expect(media()).toEqual([false, false]);
    ready.resolve();
    expect(await opening).toBe("started");
    expect(media()).toEqual([true, true]);
    expect(media(["video"])).toEqual([false, false]);
    expect(media(["audio", "video"])[1]).toBe(false);
    expect(media(["audio"], false)).toEqual([false, false]);
    event.senderFrame = {};
    expect(call("write", "first", new Uint8Array(4))).toBe(false);
    event.senderFrame = event.sender.mainFrame;
    expect(call("write", "first", new Uint8Array(4))).toBe(true);
    call("finish", "first");
    expect(media()).toEqual([false, false]);
    expect(state.finished).toBe(1);
});

test("if the Mac was locked or its window hidden during verification, no recording starts", async () => {
    for (const action of ["lock", "hide"]) {
        const { ready, checking, call, media, state, lock } = desktop();
        const opening = call("start", "first", "microphone", options);
        await checking.promise;
        if (action === "lock") lock();
        else state.hidden = true;
        ready.resolve();
        expect(await opening).toBe(action === "lock" ? "cancelled" : "inactive");
        expect(media()).toEqual([false, false]);
        expect(state.started).toBe(0);
    }
});

test("a local file pauses paired dictation and never grants microphone access", async () => {
    const { ready, call, media, sharing, messages, done } = desktop();
    expect((await call("configure", "shared", true)).shared).toBe(true);
    ready.resolve();
    expect(await call("start", "file", "file", options, "/sample.wav")).toBe("started");
    expect(sharing).toEqual(["/models", undefined]);
    expect(media()).toEqual([false, false]);
    expect(await call("start", "other", "microphone", options)).toBe("failed");
    done.resolve("incomplete");
    await done.promise;
    expect(messages).toEqual([["speech_event", { id: "file", kind: "done", omitted: true }]]);
    expect(sharing).toEqual(["/models", undefined, "/models"]);
});
