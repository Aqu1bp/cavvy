import { batch, createEffect, createRoot } from "solid-js";
import { reconcile } from "solid-js/store";
import { planLimitKey, type ServerEvent } from "@shared/protocol";
import { fromWireLimits } from "@shared/timeline";
import { servedKey } from "@words/limits";
import { focused, isPhone, machine, notify, isDesktop, showWindow } from "../lib/platform";
import { prefs } from "./prefs";
import { mayCreateFiles } from "../lib/pathcache";
import { paths } from "./filelinks";
import { setSettingsTab } from "./ui";
import { applyKeybindingsFile, keymap } from "./keybindings";
import { pickedPatch, takePicked } from "../lib/picked";
import { waitedOn } from "../lib/waited-on";
import { serversUi, setupUi, rpc, away, awayMachine, rpcFor, app, setApp, openFresh } from "./app";
import { toasts, pauseToast, toast, reportError } from "./toasts";
import { handles, adopt, keepDraft, schedule, flushSoon } from "./handles";
import { own, ownChanges, refreshSessions, forgetSession, reopen, reopenFailed, upsertSoon } from "./sessions";
import { machineModelsAgain, watchShown, slowOn } from "./machines";
import { refreshProjects } from "./home";
import { openAhead, connectionOpened, cancelAhead, activate, restoreActiveSession } from "./navigation";
import { backgroundEnded } from "./notifications";

/** Refresh in the model menu of `sessionId`: its machine's list, or this computer's. */
export function refreshModelsFor(sessionId: string | undefined, refresh = false): Promise<void> {
    const on = awayMachine(sessionId);
    if (on === undefined) return refreshModels(refresh);
    machineModelsAgain(on, rpcFor(sessionId), refresh);
    return Promise.resolve();
}

/** `after`: what the list waits for before it's taken in, once it has come (at startup, the providers: Home's "connect a model" card reads both, and says the wrong thing with the models alone). */
export async function refreshModels(refresh = false, after?: Promise<unknown>) {
    setApp("modelsLoading", true);
    try {
        const models = await rpc.call("models.list", { refresh });
        await after?.catch(() => undefined);
        setApp("models", reconcile(models, { key: "provider" }));
        setApp("modelsLoaded", true);
        usePicked();
    } finally {
        setApp("modelsLoading", false);
    }
}

export async function refreshProviders() {
    setApp("providers", reconcile(await rpc.call("providers.list", {}), { key: "id" }));
}

/**
 * Asks where plans stand now (limits.refresh), for `sessionId`'s machine: when their usage is opened (the rail's
 * card, Settings → Usage). The answers come as `limits` events; a check that fails leaves what's shown. The server
 * skips an account reported or checked a moment ago, unless `force` (Refresh) asks anyway.
 */
export function checkLimits(sessionId?: string, plans?: { provider: string; accountId?: string }[], force = false): Promise<void> {
    return rpcFor(sessionId).call("limits.refresh", { ...(plans ? { plans } : {}), ...(force ? { force } : {}) }).then(() => undefined, () => undefined);
}

export async function refreshLimits() {
    const limits = await rpc.call("limits.get", {});
    setApp("limits", reconcile(Object.fromEntries(limits.map((l) => [planLimitKey(l.provider, l.accountId), fromWireLimits(l)]))));
    // A server from before served.get has none to say: aliases are then told by their listing alone.
    const served = await rpc.call("served.get", {}).catch(() => []);
    setApp("served", reconcile(Object.fromEntries(served.map((s) => [servedKey(s.provider, s.accountId, s.model), s.served]))));
}

export async function refreshUpdate() {
    setApp("update", reconcile(await rpc.call("app.update.get", {})));
}

/** How old the last check may be when the window comes to the front before main is looked at again. */
const UPDATE_STALE_MS = 10 * 60_000;

/**
 * Coming back to the window, or to the server: main may have moved since the last check (the server's own are half an
 * hour apart). None before the server's first, which comes a few seconds after it starts.
 */
function recheckUpdate() {
    const u = app.update;
    if (document.visibilityState !== "visible" || app.conn !== "open" || !u?.checkedAt || u.unavailable || u.updating || u.checking) return;
    rpc.call("app.update.check", { maxAgeMs: UPDATE_STALE_MS }).then((info) => setApp("update", reconcile(info)), () => undefined);
}

/** What the server says about themes is handled there, loaded with the first of it or the first theme shown (App.tsx). */
export const themeEvents = () => import("./theme-events");

let keybindingsLoaded = false;
export async function refreshKeybindings() {
    const { fatal } = applyKeybindingsFile(await rpc.call("keybindings.get", {}));
    // Problems in the file are told once a window opens; reconnects stay quiet.
    if (keybindingsLoaded) return;
    keybindingsLoaded = true;
    const issues = keymap().issues;
    if (fatal || issues.length) toast(`Your keybindings file has ${issues.length === 1 ? "a problem" : `${issues.length} problems`}`, issues.some((i) => i.level === "error") ? "error" : "warn", { label: "Show", run: () => void setSettingsTab("shortcuts") });
}

/** A save of the keybindings file: applied at once, and a word on how it went. */
function keybindingsChanged(next: Parameters<typeof applyKeybindingsFile>[0]) {
    const { fatal } = applyKeybindingsFile(next);
    const show = { label: "Show", run: () => void setSettingsTab("shortcuts") };
    if (fatal) return toast(`Keybindings not reloaded: ${fatal}`, "error", show);
    const issues = keymap().issues;
    if (issues.length) {
        const errors = issues.filter((i) => i.level === "error").length;
        return toast(`Keybindings reloaded with ${issues.length} problem${issues.length === 1 ? "" : "s"}`, errors ? "error" : "warn", show);
    }
    toast(next.text === undefined ? "Keybindings file removed: default shortcuts" : "Keybindings reloaded", "info");
}

/**
 * What the user had picked for a new session on the machine the window came from (lib/picked.ts): taken up here
 * once this machine's settings and models are both in, when it has that model. Then it's this machine's too.
 */
let picked = takePicked(() => sessionStorage);
/** Still to be taken up: a window that leaves before then takes it on (lib/machines.ts). */
export const pendingPicked = () => picked;
/** How long the first screen waits for the models when a pick came with the window: after that it's let go, so the composer doesn't change once it's shown. */
const PICKED_WAIT_MS = 400;
let settingsIn = false;
function usePicked() {
    if (!picked || !settingsIn || !app.modelsLoaded) return;
    const patch = pickedPatch(picked, app.settings, app.models.flatMap((g) => g.models));
    picked = undefined;
    if (!patch) return;
    // Shown at once; what the machine then says it has is what stays.
    setApp("settings", { ...app.settings, ...patch });
    void rpc.call("settings.update", { patch }).then((s) => setApp("settings", s), (e) => (reportError(e), refreshSettings()));
}

let watchingEditor = false;
export async function refreshSettings() {
    setApp("settings", await rpc.call("settings.get", {}));
    settingsIn = true;
    usePicked();
    // Observe the first settings immediately: other startup refreshes may still be pending when the editor changes.
    if (!watchingEditor) {
        watchingEditor = true;
        // Editor changes here or seen from another window on refresh need fresh answers about which paths are links.
        createRoot(() => createEffect(() => paths.editorIs(app.settings.editor)));
    }
}

// ---------------------------------------------------------------------------
// Events

function onEvent(ev: ServerEvent) {
    switch (ev.type) {
        case "session.ops": {
            const h = handles.get(ev.sessionId);
            if (!h || ev.seq <= h.seq) return;
            h.seq = ev.seq;
            h.queue.push(...ev.ops);
            if (waitedOn(ev.ops)) flushSoon(h);
            else schedule(h);
            // A file named before it existed becomes a link once it may (an edit landed, or the turn ended).
            if (mayCreateFiles(ev.ops)) paths.forgetMissing(ev.sessionId);
            return;
        }
        case "sessions.upsert":
            ownChanges.heard(ev);
            upsertSoon(own(ev.session));
            return;
        case "sessions.remove":
            ownChanges.heard(ev);
            forgetSession(ev.id);
            return;
        case "session.reload":
            // A delete that failed closed it: a fresh snapshot into the same handle, so the view and draft stay.
            if (handles.has(ev.sessionId)) void openFresh(ev.sessionId).then(adopt, (e) => reopenFailed(ev.sessionId, e));
            return;
        case "draft": {
            const d = { text: ev.text, images: ev.images, files: ev.files, after: ev.after };
            const h = handles.get(ev.sessionId);
            if (h) h.addDraft(d);
            else keepDraft(ev.sessionId, d);
            return;
        }
        case "toast":
            toast(ev.message, ev.level);
            return;
        case "limits":
            setApp("limits", planLimitKey(ev.limits.provider, ev.limits.accountId), reconcile(fromWireLimits(ev.limits)));
            return;
        case "served":
            setApp("served", servedKey(ev.served.provider, ev.served.accountId, ev.served.model), ev.served.served);
            return;
        case "keybindings.changed":
            keybindingsChanged(ev.keybindings);
            return;
        case "themes.changed":
        case "theme.apply":
            // A window on a server hears this computer's themes on its connection here (lib/machines.ts), not the server's.
            if (!machine) void themeEvents().then((m) => m.onThemeEvent(ev));
            return;
        case "app.update":
            // In a window on a server, this computer's Cavvy says (lib/machines.ts): the server's has no app to update.
            if (!machine) setApp("update", reconcile(ev.info));
            return;
        case "providers.signIn":
            // A sign-in the setup screen started: its own code hears how it goes.
            void setupUi().then((m) => m.onCliSignIn(ev));
            return;
        case "models.changed":
            void refreshProviders().catch(() => undefined);
            // A provider removed resets the defaults that named it, and changes what Automatic picks.
            void refreshSettings().catch(() => undefined);
            // A fetch in flight gets the new list anyway.
            if (!app.modelsLoading) void refreshModels().catch(() => undefined);
            return;
        case "servers.changed":
            // An agent added or removed a server: the first one changes what this window shows (its sessions, where a new one runs).
            if (app.hello) setApp("hello", "servers", ev.count);
            if (ev.count) void serversUi().then((m) => m.connected());
            return;
        case "notify": {
            if (ev.kind === "background") return backgroundEnded(ev);
            if (!prefs.notifications) return;
            if (focused() && app.activeId === ev.sessionId) return;
            if (ev.kind === "done" && focused()) return;
            // In a window on a server the machine is named, as it is for sessions on machines no window is on.
            void notify(machine ? `${machine}: ${ev.title}` : ev.title, ev.body, () => void activate(ev.sessionId), isPhone ? { id: ev.sessionId } : undefined);
            return;
        }
    }
}

/** How long the window waits for the first screen before it shows what there is (the splash, while the server starts). */
const SHOW_WINDOW_MS = 1000;

export function start() {
    setTimeout(showWindow, SHOW_WINDOW_MS);
    document.addEventListener("visibilitychange", () => {
        for (const t of toasts) pauseToast(t.id, "hidden", document.hidden);
        recheckUpdate();
    });
    window.addEventListener("focus", recheckUpdate);
    rpc.onSlow((slow) => slowOn(rpc, slow));
    rpc.onEvent(onEvent);
    watchShown();
    rpc.onState((s) => {
        if (s === "open") connectionOpened();
        batch(() => {
            if (s !== "open") for (const h of handles.values()) if (!away.has(h.id)) h.setReady(false);
            setApp("conn", s);
        });
        // A screen that won't change by itself (a link that needs the terminal, a server that's gone) shows at once.
        if (s === "unauthorized" || s === "unavailable") showWindow();
        if (s !== "open") return;
        void (async () => {
            try {
                // To a server's Cavvy this window is a page like any other: what the desktop app lends its own Cavvy
                // (its browser, its folders) is this computer's, not the server's.
                setApp("hello", await rpc.call("hello", { client: isDesktop && !machine ? "desktop" : "browser" }));
                // After a reconnect, the sessions it had open, all at once, with the lists: each with only what it
                // missed while the connection was down when the server still has that (a round trip and those bytes),
                // else from a fresh snapshot. (Another machine's, opened here, are on a connection of their own.)
                const reopened = Promise.all([...handles.values()].filter((h) => !h.ready() && !away.has(h.id)).map(reopen));
                if (machine || app.hello?.servers) void serversUi().then((m) => m.connected());
                openAhead();
                const providers = refreshProviders();
                const lists = Promise.all([refreshSessions(), refreshProjects(), refreshSettings(), providers, refreshKeybindings().catch(() => undefined), prefs.themeId && themeEvents().then((m) => m.refreshThemes(), () => undefined)]);
                // The models are asked for with the lists (the composer names its model from them, offers its efforts,
                // and a pick brought from another machine is checked against them), but after them, and not waited
                // for: the machine answers in the order it's asked, and the first screen waits for the lists (asked
                // for first, the models put 60 ms on a switch to a server).
                const models = refreshModels(false, providers).catch(() => undefined);
                await lists;
                // That pick is in the composer from the first screen, or not at all: the models are waited for, a moment.
                if (picked) await Promise.race([models, new Promise((r) => setTimeout(r, PICKED_WAIT_MS))]);
                picked = undefined;
                void refreshLimits().catch(() => undefined);
                // A server from before app.update.get has nothing to say: no update state, no button.
                void refreshUpdate().then(recheckUpdate, () => undefined);
                await reopened;
                await restoreActiveSession();
                // Path lookups that failed while it was down are asked again.
                paths.retryFailed();
            } catch (e) {
                // The start failed before the session asked for ahead was shown: the next try asks again.
                cancelAhead();
                reportError(e);
            }
            // The first run's screen is a picture: drawn too, or SHOW_WINDOW_MS is up.
            if (!machine && !app.homeCwd) await setupUi().then((m) => m.drawn, () => undefined);
            // The first screen is drawn, with what it shows: the window comes up on it.
            showWindow();
        })();
    });
    void rpc.connect();
}
