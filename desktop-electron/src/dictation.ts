import { app, dialog, globalShortcut, ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from "electron";
import { lstat, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { SpeechKit } from "../../src/agent/speech-kit";
import { recognize, type LocalRecording } from "../../src/agent/speech-runner";
import { vocabulary } from "../../src/transcript/dictation";
import { speechOptions, type SpeechAccess, type SpeechEvent, type SpeechStart } from "../../src/transcript/speech";

const supported = process.platform === "darwin" && process.arch === "arm64";
const file = (name: "model" | "words") => join(app.getPath("userData"), "speech-" + name + ".json");

async function read(name: "model" | "words"): Promise<unknown> {
    try { return JSON.parse(await readFile(file(name), "utf8")); } catch { return undefined; }
}

async function save(name: "model" | "words", value: unknown) {
    const dest = file(name), tmp = dest + "." + randomUUID();
    try {
        await writeFile(tmp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
        await rename(tmp, dest);
    } finally {
        await unlink(tmp).catch(() => {});
    }
}

interface Job {
    id: string;
    sender: WebContents;
    control: AbortController;
    audio?: LocalRecording;
    microphone?: boolean;
}

const kit = new SpeechKit();
let active: Job | undefined;
let sharing: string | undefined, remote = false, shortcut = false;
let configureServer: ((folder?: string) => void) | undefined;
const key = "CommandOrControl+Alt+Shift+D";
const access = (): SpeechAccess => ({ remote, shared: !!sharing, shortcut });

export function speechServer(send?: (folder?: string) => void) {
    configureServer = send;
    if (sharing && !active) send?.(sharing);
}

export function phoneActivity(window: BrowserWindow | undefined, busy: boolean) {
    if (busy === remote) return;
    remote = busy;
    app.dock?.setBadge(busy ? "♫" : "");
    if (window && !window.isDestroyed()) window.webContents.send("speech_event", { kind: "access", access: access() });
}

function ended(job: Job) {
    if (active !== job) return;
    active = undefined;
    if (sharing) configureServer?.(sharing);
}

const begin = (sender: WebContents, id: unknown) => {
    if (active || remote || typeof id !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(id)) return;
    const job: Job = { id, sender, control: new AbortController() };
    // Give a local recording exclusive use until it has finished.
    if (sharing) configureServer?.();
    active = job;
    return job;
};

function notify(job: Job, event: SpeechEvent) {
    if (job === active && !job.sender.isDestroyed()) job.sender.send("speech_event", event);
}

export function abandonSpeech(microphoneOnly = false) {
    const job = active;
    if (!job || (microphoneOnly && !job.microphone)) return;
    if (microphoneOnly) notify(job, { id: job.id, kind: "failed" });
    job.control.abort();
    ended(job);
}

async function choose(window: BrowserWindow, job: Job, folderDrop: unknown): Promise<SpeechStart> {
    try {
        let selected = folderDrop;
        if (selected === undefined) {
            const choice = await dialog.showOpenDialog(window, {
                title: "Choose LocalSpeech", buttonLabel: "Use LocalSpeech", properties: ["openDirectory", "noResolveAliases"],
            });
            if (active !== job || choice.canceled) return "cancelled";
            selected = choice.filePaths[0];
        }
        if (typeof selected !== "string" || !isAbsolute(selected)) return "missing";
        const { folder } = await kit.verify(selected, job.control.signal);
        if (active !== job) return "cancelled";
        await save("model", folder);
        if (active !== job) return "cancelled";
        if (sharing) sharing = folder;
        return "started";
    } catch {
        return active === job ? "missing" : "cancelled";
    } finally {
        ended(job);
    }
}

async function start(window: BrowserWindow, job: Job, input: unknown, value: unknown, selected: unknown,
    away: () => boolean): Promise<SpeechStart> {
    const { id, control: { signal } } = job;
    try {
        const options = speechOptions(value);
        if (!options || (input !== "file" && input !== "microphone")) return "failed";
        // A screen lock or a hidden window during a cold model check must
        // cancel this request before the renderer can ask for any audio.
        job.microphone = input === "microphone";
        const inactive = () => away() || window.isMinimized() || !window.isVisible() || !window.isFocused();
        if (job.microphone && inactive()) return "inactive";
        const folder = await read("model");
        if (typeof folder !== "string" || !isAbsolute(folder)) return "missing";
        if (active !== job) return "cancelled";
        let path: string | undefined;
        if (input === "file") {
            if (typeof selected !== "string" || !isAbsolute(selected) || !(await lstat(selected)).isFile()) return "failed";
            path = selected;
        }
        const checked = await kit.verify(folder, signal).catch(() => undefined);
        if (active !== job) return "cancelled";
        if (!checked) return "missing";
        if (job.microphone && inactive()) return "inactive";
        const recording = recognize(checked.executable, options, path, signal, (part) => notify(job, { id, kind: "part", part }), job.microphone);
        job.audio = recording;
        void recording.done.then((result) => {
            if (active !== job) return;
            notify(job, result === "ok" || result === "incomplete" ? { id, kind: "done", omitted: result === "incomplete" } : { id, kind: "failed" });
            ended(job);
        });
        return "started";
    } catch {
        return active === job ? "failed" : "cancelled";
    } finally {
        if (!job.audio) ended(job);
    }
}

// Guest browser tabs use their own partitions. In the app's own session restrict
// media to audio, the top frame and the lifetime of a verified recording.
export function speechPermissions(window: BrowserWindow, origin: string) {
    if (!supported) return;
    const gui = window.webContents;
    const session = gui.session;
    const ours = (who: WebContents | null, details: { isMainFrame: boolean; requestingUrl?: string }) =>
        who === gui && details.isMainFrame && details.requestingUrl?.startsWith(origin + "/");
    session.setPermissionCheckHandler((who, permission, _origin, details) => {
        if (permission !== "media") return who === gui;
        return Boolean(ours(who, details) && active?.microphone && active.audio && details.mediaType === "audio");
    });
    session.setPermissionRequestHandler((who, permission, allow, details) => {
        if (permission !== "media") return allow(who === gui);
        const types = "mediaTypes" in details && details.mediaTypes;
        allow(Boolean(ours(who, details) && active?.microphone && active.audio && types && types.length === 1 && types[0] === "audio"));
    });
}

export function speechBridge(window: () => BrowserWindow | undefined, fromGui: (e: IpcMainEvent | IpcMainInvokeEvent) => boolean,
    show: () => void, away: () => boolean) {
    if (!supported) return;
    const allowed = (event: IpcMainEvent | IpcMainInvokeEvent) => fromGui(event) && event.senderFrame === event.sender.mainFrame;
    ipcMain.handle("speech_info", async (e) => {
        if (!allowed(e)) return;
        const installed = await kit.matches(await read("model"));
        return { installed, rules: vocabulary(await read("words")), access: access() };
    });
    // Both permissions expire when Cavvy quits. The shortcut only opens an
    // editor. The person must press Record even when invoking it from another app.
    ipcMain.handle("speech_configure", async (e, option: unknown, on: unknown) => {
        if (!allowed(e) || typeof on !== "boolean") return;
        if (option === "shared" && configureServer && !active) {
            const model = on ? await read("model") : undefined;
            if (!active && !e.sender.isDestroyed() && allowed(e)) {
                sharing = typeof model === "string" && isAbsolute(model) ? model : undefined;
                configureServer?.(sharing);
            }
        }
        if (option === "shortcut" && on !== shortcut) {
            if (on) {
                shortcut = globalShortcut.register(key, () => {
                    show();
                    window()?.webContents.send("speech_open");
                });
            } else {
                globalShortcut.unregister(key);
                shortcut = false;
            }
        }
        return access();
    });
    ipcMain.handle("speech_save", async (e, rules: unknown) => {
        if (!allowed(e) || !Array.isArray(rules) || rules.length > 128) return false;
        try {
            await save("words", vocabulary(rules));
            return true;
        } catch { return false; }
    });
    ipcMain.handle("speech_start", (e, id: unknown, input: unknown, options: unknown, path: unknown) => {
        const owner = window();
        if (!owner || !allowed(e)) return "failed";
        const job = begin(e.sender, id);
        if (!job) return "failed";
        return input === "choose" ? choose(owner, job, path) : start(owner, job, input, options, path, away);
    });
    ipcMain.handle("speech_write", (e, id: unknown, data: unknown) =>
        allowed(e) && active?.microphone && active.id === id && data instanceof Uint8Array
            ? active.audio?.write(data) ?? false : false);
    ipcMain.on("speech_finish", (e, id: unknown) => {
        if (!allowed(e) || !active?.microphone || active.id !== id) return;
        active.microphone = false;
        active.audio?.finish();
    });
    ipcMain.on("speech_cancel", (e, id: unknown) => {
        if (allowed(e) && active && active.id === id) abandonSpeech();
    });
}
