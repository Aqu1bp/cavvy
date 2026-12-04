// A session's use of the person's Mac (src/tools/desktop-tools.ts): the apps they said it may use, the refs of its
// last look, and whether they've used those apps since. It acts in the background (the app stays where it is, the
// person keeps their pointer and keyboard), or in front when a call asks. One helper (helper.swift) serves every
// session on the machine: it starts on first use and stops a minute after the last call ends.
//
// What may be touched is decided here (the pids of the session's approved apps, never one that's never offered) and
// checked by the helper right before each event goes out, against what's on the screen then.

import { randomBytes } from "crypto";
import { obtain, openSettingsPage, resetGrant, revealInFinder, type AccessAsker, type AccessTiming, type Seen } from "./access";
import { neverOffered, neverOfferedMessage } from "./apps";
import { DesktopGrants, type GrantedApp } from "./grants";
import { homedir } from "os";
import { dirname } from "path";
import { DesktopError, DesktopHelper, HELPER_NAME, forgetTrusted, helperApp, helperBinary, helperIdentity, noteTrusted, trustedBefore, type DesktopHelperLike, type Grant, type Reply } from "./helper";
import { outlineApp, refStill, type DesktopNode, type DesktopRef } from "./outline";

export { DesktopError };

const IDLE_MS = 60_000;

const PANE = "System Settings → Privacy & Security";
// Newer macOS lists the apps that may control the Mac under "Device Control and Data Access" (seen on 27.0, which
// version first did isn't known here); earlier ones, under "Accessibility".
const CONTROL = `${PANE} → Accessibility (on newer macOS, Device Control and Data Access)`;
const SCREEN = `${PANE} → Screen & System Audio Recording`;
/** What to turn on for a grant, and where: the helper by the name System Settings lists (a test copy's has its own). */
const turnOn = (g: Grant, name = HELPER_NAME) => `Turn on ${name} in ${g === "screen" ? SCREEN : CONTROL}, then try again.`;
export const ACCESSIBILITY_LINE = turnOn("accessibility");
export const SCREEN_LINE = turnOn("screen");

/**
 * A new build of the helper, where an earlier one had the grant: macOS shows the switch on but no longer counts it,
 * and asks nothing (seen on macOS 27.0). Taking it out and adding it again is what works.
 */
export function staleLine(g: "accessibility" | "screen"): string {
    const dir = dirname(helperApp());
    const where = dir.startsWith(`${homedir()}/`) ? `~${dir.slice(homedir().length)}` : dir;
    const { name } = helperIdentity();
    return `${name} was updated, and macOS no longer counts its switch: in ${g === "screen" ? SCREEN : CONTROL}, remove it with −, add it again with + (${name}.app, in ${where}) and turn it on, then try again.`;
}
const NO_APPS = "No app is yours to use yet: ask with DesktopControl action=request_access app=<name>.";
export const WATCH_LINE = `In ${PANE}, check that ${HELPER_NAME} is on under Accessibility (on newer macOS, Device Control and Data Access) and Input Monitoring, then try again.`;
export const USED_NOTE = "The user used this app since you last looked: it may not be where you left it.";
const STOPPED = "Stopped: the user used the mouse or keyboard while this action had them (front), so it's unfinished. Take a new snapshot before going on.";
const STOPPED_BACKGROUND = "Stopped: the user is using this app, so the action is unfinished. Take a new snapshot before going on.";
/** The app didn't answer an action in time: it's usually showing a dialog the action opened. */
const UNSURE = " The app didn't confirm it: it may be showing a dialog.";
/** After a mouse click, a drag, a scroll or keys in the background that left the app as it was: in front is what's left. */
const UNCHANGED = "Nothing in the app changed. If it should have, repeat the action with front true.";
/** After an element pressed by its ref left the app as it was: a mouse click at its place comes before the front. */
const UNCHANGED_PRESSED = "Nothing in the app changed. If it should have, click it with the mouse instead: its ref from the outline below, with mouse true. That's still in the background.";
/** A place is a place in a picture the agent took: the place a model reads off a screenshot, as it reads it. */
const noShot = (app: string) => `Not done: x and y are a place in your last screenshot of ${app}, and you haven't taken one. Take it with DesktopScreenshot, or use a ref from the outline.`;
/** `front` asked for before the background's own mouse or keys went nowhere: it would take the person's pointer and keyboard for nothing. */
const FRONT_FIRST = "Not done: front takes the user's pointer and keyboard. It's only for a mouse click (by x and y, or a ref with mouse true), a drag, a scroll or keys that just changed nothing in the background: do that first.";
/** After anything else that left the app as it was (text put in a field, a command chosen): nothing more to try. */
const UNCHANGED_PLAIN = "Nothing in the app changed.";
/** The ways the helper acts with mouse events or keys of its own: what the front can do instead. */
const EVENTS = new Set(["mouse", "wheel", "key", "keys"]);

// ---------------------------------------------------------------------------
// The helper, shared.

let shared: DesktopHelperLike | undefined;
let starting: Promise<DesktopHelperLike> | undefined;
/** Helpers that can't see a grant given since they started: stopped once nothing uses them. */
let retired: DesktopHelperLike[] = [];
let busy = 0;
let idle: ReturnType<typeof setTimeout> | undefined;
/** macOS has been asked to show the person its Accessibility prompt, by this helper. */
let promptedAccessibility = false;
let starter: () => Promise<DesktopHelperLike> = async () => DesktopHelper.start(await helperBinary());

let openPage: (g: Grant) => Promise<boolean> = openSettingsPage;
let revealer: (path: string) => Promise<boolean> = revealInFinder;
let resetter: (g: Grant, bundleId: string) => Promise<string | undefined> = resetGrant;
let timing: AccessTiming | undefined;

/** Tests: start a fake helper instead. */
export function setDesktopHelperStarter(fn: (() => Promise<DesktopHelperLike>) | undefined) {
    starter = fn ?? (async () => DesktopHelper.start(await helperBinary()));
}

/** Tests: open no page (say whether it opened instead), reset nothing (say what was asked), check for the switch at once. */
export function setDesktopAccess(o: { open?: (g: Grant) => Promise<boolean>; reveal?: (path: string) => Promise<boolean>; reset?: (g: Grant, bundleId: string) => Promise<string | undefined>; timing?: AccessTiming } | undefined) {
    openPage = o?.open ?? openSettingsPage;
    revealer = o?.reveal ?? revealInFinder;
    resetter = o?.reset ?? resetGrant;
    timing = o?.timing;
}

/** Tests: stop the helper and forget it. */
export function resetDesktop() {
    if (idle) clearTimeout(idle);
    idle = undefined;
    shared?.stop();
    shared = undefined;
    starting = undefined;
    for (const h of retired) h.stop();
    retired = [];
    busy = 0;
    promptedAccessibility = false;
}

async function helper(): Promise<DesktopHelperLike> {
    if (shared?.running) return shared;
    starting ??= (async () => {
        const h = await starter();
        await h.ready;
        h.onExit(() => {
            if (shared === h) shared = undefined;
        });
        shared = h;
        promptedAccessibility = false;
        return h;
    })().finally(() => (starting = undefined));
    return starting;
}

function stopShared() {
    shared?.stop();
    shared = undefined;
}

/** The running helper no longer serves new calls: one started after a grant sees it. */
function retire() {
    if (!shared) return;
    retired.push(shared);
    shared = undefined;
}

/**
 * Runs `fn` with the helper; it stops a minute after nothing uses it. When macOS hasn't given the helper what `fn`
 * needs, the person is asked (`ask`: their card) and `fn` runs again once they've given it: nothing it does goes out
 * before the grant is checked.
 */
async function withHelper<T>(fn: (h: DesktopHelperLike) => Promise<T>, ask?: SessionAsker): Promise<T> {
    if (idle) clearTimeout(idle);
    idle = undefined;
    busy++;
    try {
        try {
            return await fn(await helper());
        } catch (e) {
            const g = grantOf(e);
            if (!g) throw e;
            await access(g, ask);
            return await fn(await helper());
        }
    } finally {
        busy--;
        if (!busy) {
            for (const h of retired) h.stop();
            retired = [];
            idle = setTimeout(() => {
                idle = undefined;
                stopShared();
            }, IDLE_MS);
            idle.unref?.();
        }
    }
}

/**
 * A tree as text with each node's keys in one order, to tell whether the app changed: the helper's JSON lists them in
 * any order, read to read (Swift's dictionaries have none), so the same app can come back as different text.
 */
function sameKeys(v: unknown): string {
    return JSON.stringify(v, (_k, x: unknown) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x));
}

/** A session's way of asking, with the cards it has up, so that two calls at once share one card for a grant. */
export interface SessionAsker extends AccessAsker {
    asking?: Map<Grant, Promise<Seen>>;
}

/** The grant a helper's refusal says is missing. */
function grantOf(e: unknown): Grant | undefined {
    if (!(e instanceof DesktopError)) return undefined;
    return e.code === "accessibility" || e.code === "screen" ? e.code : undefined;
}

/** What to turn on, and where, in one line: for where there's no card, and after one that didn't get it. */
function grantLine(g: Grant): string {
    if (trustedBefore(g)) return staleLine(g);
    return turnOn(g, helperIdentity().name);
}

/**
 * Gets the grant, or throws what the agent is told: with a card, the person's (shared by the session's calls at once);
 * without one, macOS's own prompt (once for each helper) and the line.
 */
async function access(g: Grant, ask?: SessionAsker): Promise<void> {
    if (!ask?.card) {
        const h = await helper();
        // A switch macOS shows on but no longer counts is taken out first, so that asking lists the helper afresh.
        if (trustedBefore(g)) await accessDeps.reset(g).catch(() => undefined);
        if (g === "accessibility" && !promptedAccessibility) {
            promptedAccessibility = true;
            await h.call({ op: "status", ask: g }).catch(() => undefined);
        }
        if (g === "screen") {
            await h.call({ op: "status", ask: g }).catch(() => undefined);
            // A process sees a new Screen Recording grant only once it starts again.
            retire();
        }
        throw new DesktopError(grantLine(g), g);
    }
    const asking = (ask.asking ??= new Map());
    let p = asking.get(g);
    if (!p) {
        const card = ask.card(ask.signal ?? new AbortController().signal);
        p = obtain(g, card, accessDeps, { name: helperIdentity().name, page: g === "screen" ? SCREEN : CONTROL, line: () => grantLine(g), stale: trustedBefore(g), signal: ask.signal }).finally(() => asking.delete(g));
        asking.set(g, p);
    }
    const seen = await p;
    // The running helper can't see a Screen Recording grant (nor, if only a new one saw it, Accessibility): the next
    // call starts another.
    if (g === "screen" || seen === "fresh") retire();
}

const key = (g: Grant) => (g === "screen" ? "screen" : "accessibility");

const accessDeps = {
    request: async (g: Grant) => (await (await helper()).call({ op: "status", ask: g })).dialog === true,
    guide: async (on: boolean) => {
        // Only a helper that's running has a note to take away.
        if (!on && !shared?.running) return;
        await (await helper()).call({ op: "guide", show: on });
    },
    dialogUp: async () => (await (await helper()).call({ op: "status", dialog: true })).dialog === true,
    open: (g: Grant) => openPage(g),
    reveal: () => revealer(helperApp()),
    async check(g: Grant, fresh: boolean): Promise<boolean> {
        if (!fresh) return (await (await helper()).call({ op: "status" }))[key(g)] === true;
        const probe = await starter();
        try {
            const said = await Promise.race([probe.ready, new Promise<Reply>((resolve) => setTimeout(() => resolve({}), 5000).unref?.())]);
            return said[key(g)] === true;
        } finally {
            probe.stop();
        }
    },
    async reset(g: Grant): Promise<string | undefined> {
        const error = await resetter(g, helperIdentity().bundleId);
        if (!error) forgetTrusted(g);
        return error;
    },
    get timing() {
        return timing;
    },
};

/** A command, with the grants it shows the helper has noted (so that a later build without them can say why). */
async function call(h: DesktopHelperLike, command: Record<string, unknown>, timeoutMs?: number): Promise<Reply> {
    const r = await h.call(command, timeoutMs);
    if (command.op === "look" || command.op === "open") noteTrusted("accessibility");
    if (command.op === "screenshot") noteTrusted("screen");
    return r;
}

// ---------------------------------------------------------------------------

export interface AppInfo {
    name: string;
    bundleId: string;
    pid?: number;
    path?: string;
    front?: boolean;
    hidden?: boolean;
    running?: boolean;
    /** What the running app calls itself, where that isn't the name it was given by ("Code", for Visual Studio Code). */
    alias?: string;
}

interface Running {
    /** The session's approved apps that are running. */
    apps: AppInfo[];
    pids: number[];
    /** The app with keyboard focus. */
    front?: number;
    /** Every app running, approved or not (names only go to the agent). */
    all: AppInfo[];
    /** Cavvy, and the terminal it may run in. */
    ancestors: number[];
}

export interface DesktopSessionOptions {
    /** Tests: how long to wait for an app's tree to be still after an action. */
    settleMs?: number;
}

/** An app just read: what's running, which app, and what the helper said. */
interface Read {
    r: Running;
    app: AppInfo;
    reply: Reply;
}

/** An action under way: its commands go through `send`, which checks the signal first and adds the action's token. */
interface Acting {
    h: DesktopHelperLike;
    r: Running;
    /** The app the action goes to (a ref's own app, once resolved: `did`). */
    app: AppInfo;
    /** In front: the real pointer and keyboard. */
    front: boolean;
    /** Sends a command with the session's apps and the action's token. */
    send: (command: Record<string, unknown>, timeoutMs?: number) => Promise<Reply>;
    /** Which app the action turned out to be in: the one read afterwards. */
    did: (pid: number) => void;
    /** The app as it was read right before the action (a ref's own look), to tell whether the action changed it. */
    was: (tree: unknown) => void;
    /** How the helper did it ("press", "mouse", …), and for an element named by ref, where it is: what to say when nothing changed. */
    went: (how: unknown, ref?: { x: number; y: number }) => void;
    /** Nothing was meant to change: no word about it. */
    quiet: () => void;
    /** The apps' windows as last read in this action, by window number: where each is now. */
    windows?: Map<number, [number, number]>;
}

export interface Target {
    ref?: string;
    x?: number;
    y?: number;
}

/** Where an action goes: which app (default: the one last read or used), and whether in front. */
export interface Where {
    app?: string;
    /** As the person would: the app in front, the real pointer and keyboard. */
    front?: boolean;
}

/** A place an action was resolved to: a point, and (from a ref) the element at it in the read just made. */
interface Place {
    x: number;
    y: number;
    name: string;
    pid: number;
    ref?: DesktopRef;
    node?: number;
    gen?: number;
}

const appList = (apps: AppInfo[]) => apps.map((a) => a.name).join(", ");

/** Where each window a read lists is on the screen, by its number. */
function windowsOf(reply: Reply): Map<number, [number, number]> {
    const out = new Map<number, [number, number]>();
    for (const w of Array.isArray(reply.windows) ? (reply.windows as { n?: number; frame?: number[] }[]) : []) {
        if (typeof w.n === "number" && w.frame?.length === 4) out.set(w.n, [w.frame[0]!, w.frame[1]!]);
    }
    return out;
}
const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export class DesktopSession {
    /** Apps the person said this session may use. Kept until the session ends. */
    readonly grants = new DesktopGrants();
    private refs = new Map<string, DesktopRef>();
    private lastRef = 0;
    /**
     * The agent's last screenshot of each app (by bundle id): where its top left was on the screen, and its biggest
     * window then, by which the picture is followed if the window has moved since.
     */
    private shots = new Map<string, { x: number; y: number; width: number; height: number; anchor?: { n: number; x: number; y: number } }>();
    /** Where the person's use of the session's apps stood when the agent last looked: the helper it was counted by, and the count. */
    private seen?: { helper: number; used: number };
    /** Names the agent asked for, found (validate, then the prompt and the run, look them up once). */
    private found = new Map<string, { app?: AppInfo; error?: string; at: number }>();
    /** The app last read or used, by bundle id: where an action goes that names none. */
    private current?: string;
    /** Apps (by bundle id) where an action in the background just went nowhere: the next action there may be in front. */
    private stuck = new Set<string>();

    /** How this session asks the person for macOS's grants: set by the tool call under way (desktopOf). */
    private asker: SessionAsker = {};

    constructor(private o: DesktopSessionOptions = {}) {}

    /** The call under way's card and signal, for a grant it finds missing. */
    asking(ask: AccessAsker) {
        this.asker.card = ask.card;
        this.asker.signal = ask.signal;
    }

    /** The apps this session may use. */
    approved(): GrantedApp[] {
        return this.grants.list();
    }

    isApproved(bundleId: string): boolean {
        return this.grants.has(bundleId);
    }

    private async running(h: DesktopHelperLike): Promise<Running> {
        const r = await call(h, { op: "apps" });
        const ancestors = Array.isArray(r.ancestors) ? (r.ancestors as number[]) : [];
        const all = (Array.isArray(r.apps) ? (r.apps as AppInfo[]) : []).filter((a) => !neverOffered({ name: a.name, bundleId: a.bundleId, own: a.pid !== undefined && ancestors.includes(a.pid) }));
        // A running app may call itself something else than the app the person gave ("Code", for Visual Studio
        // Code): it goes by the name it was given by, and answers to both.
        const given = this.approved();
        const apps = all
            .filter((a) => a.bundleId && this.grants.has(a.bundleId))
            .map((a) => {
                const g = given.find((x) => sameId(x.bundleId, a.bundleId));
                return g && g.name !== a.name ? { ...a, name: g.name, alias: a.name } : a;
            });
        const front = all.find((a) => a.front)?.pid ?? (r.apps as AppInfo[] | undefined)?.find((a) => a.front)?.pid;
        return { apps, pids: apps.map((a) => a.pid!).filter((p) => typeof p === "number"), front, all, ancestors };
    }

    /**
     * An app by the name the agent gave, as it's installed: undefined and why not, when it isn't there or is never
     * offered. Looked up once a minute at most for the same name (validating a call, then asking, then running it).
     */
    async find(name: string, o: { asked?: boolean } = {}): Promise<{ app?: AppInfo; error?: string }> {
        const key = name.trim().toLowerCase();
        const known = this.found.get(key);
        // `asked`: the app the person was asked about, however long they took (not one found by that name since).
        if (known && (o.asked || Date.now() - known.at < 60_000)) return known;
        const byName = neverOffered({ name });
        if (byName) return this.remember(key, { error: neverOfferedMessage(name, byName) });
        const r = await withHelper((h) => call(h, { op: "find", name }));
        if (r.found !== true) return this.remember(key, { error: `There's no app called ${name} on this Mac.` });
        const app = r.app as AppInfo;
        // Grants are kept by bundle id: an app without one can't be given.
        if (!app.bundleId) return this.remember(key, { error: `${app.name} can't be used.` });
        const ancestors = Array.isArray(r.ancestors) ? (r.ancestors as number[]) : [];
        const own = app.pid !== undefined && ancestors.includes(app.pid);
        const why = neverOffered({ name: app.name, bundleId: app.bundleId, own });
        return this.remember(key, why ? { error: neverOfferedMessage(app.name, why, own) } : { app });
    }

    private remember(key: string, v: { app?: AppInfo; error?: string }) {
        this.found.set(key, { ...v, at: Date.now() });
        return v;
    }

    /**
     * The person said yes: the app may be used until the session ends. macOS's grants are asked for now, while the
     * person is here: Accessibility, which everything takes, then Screen Recording for pictures, which they can
     * leave. Says what's missing for it to work, if anything.
     */
    async grant(name: string): Promise<string> {
        const { app, error } = await this.find(name, { asked: true });
        if (!app) throw new DesktopError(error!);
        this.grants.add({ name: app.name, bundleId: app.bundleId });
        this.current = app.bundleId;
        const ready = `You can use ${app.name} until this session ends.`;
        const need = (g: Grant) =>
            withHelper(async (h) => {
                if ((await h.call({ op: "status" }))[key(g)] !== true) throw new DesktopError(g === "screen" ? "Screen Recording isn't on." : "Accessibility isn't on.", g);
            }, this.asker).then(
                () => undefined,
                (e: Error) => (e instanceof DesktopError && e.code === "cancelled" ? Promise.reject(e) : e instanceof DesktopError ? e.message : undefined),
            );
        const missing = await need("accessibility");
        if (missing) return `${ready} ${missing}`;
        // Only where there's a card to leave: without one, a picture asks when one is first taken.
        const shots = this.asker.card ? await need("screen") : undefined;
        const note = shots ? " Screenshots aren't available (Screen Recording is off): read apps with DesktopSnapshot." : "";
        return `${ready}${app.running ? "" : " It isn't running: DesktopControl action=open starts it."}${note}`;
    }

    /** What's running, and which of it this session may use. */
    async list(): Promise<string> {
        return withHelper(async (h) => {
            const r = await this.running(h);
            const others = r.all.filter((a) => !r.apps.includes(a));
            const lines: string[] = [];
            lines.push(this.grants.size ? `Apps you may use: ${this.approved().map((g) => `${g.name}${r.apps.some((a) => sameId(a.bundleId, g.bundleId)) ? " (running)" : " (not running)"}`).join(", ")}.` : "No app is yours to use yet.");
            if (others.length) lines.push(`Other apps running: ${others.map((a) => a.name).join(", ")}.`);
            lines.push("Ask for one with DesktopControl action=request_access app=<name>.");
            return lines.join("\n");
        }, this.asker);
    }

    /** Starts an approved app if it isn't running, behind what the person is using; `front` brings it to the front. */
    async open(name: string, signal?: AbortSignal, o: { front?: boolean } = {}): Promise<string> {
        const { app, error } = await this.find(name);
        if (!app) throw new DesktopError(error!);
        if (!this.isApproved(app.bundleId)) throw new DesktopError(`${app.name} isn't an app you may use: ask with DesktopControl action=request_access app=${app.name}.`);
        return withHelper(async (h) => {
            const r = await call(h, { op: "open", bundleId: app.bundleId, ...(o.front ? { front: true } : {}) }, 30_000);
            stopped(signal);
            this.current = app.bundleId;
            // Found again next time: it's running now.
            this.found.delete(name.trim().toLowerCase());
            if (o.front) return r.front === true ? `${app.name} is in front.` : `${app.name} is open, but not in front yet.`;
            return r.started === true ? `${app.name} is open, in the background.` : `${app.name} is running.`;
        }, this.asker);
    }

    /**
     * Whether the person has used the session's apps since the agent last looked: clicked, typed or scrolled in them
     * (input elsewhere, Cavvy's prompts included, doesn't count), as `reply` (a look at them) counts. A helper started
     * since couldn't count: undefined.
     */
    private touched(h: DesktopHelperLike, reply: Reply | undefined): boolean | undefined {
        if (!this.seen || !reply) return false;
        if (this.seen.helper !== h.pid) return undefined;
        return this.seen.used !== Number(reply.used ?? 0);
    }

    /** What a ref stands for, as the person is asked about it ("button \"Bold\""), if the last outline had it. */
    refName(ref: string): string | undefined {
        const r = this.refs.get(ref.replace(/^\[|\]$/g, ""));
        if (!r) return undefined;
        const role = r.word ?? (r.role.replace(/^AX/, "").toLowerCase() || "element");
        return r.name && r.name.toLowerCase() !== role ? `${role} ${JSON.stringify(r.name.length > 60 ? `${r.name.slice(0, 60)}…` : r.name)}` : role;
    }

    /** The app a call is about, as the person is asked about it: the one named, else the one last read or used. */
    appName(name?: string): string | undefined {
        const want = name?.trim().replace(/\.app\/?$/i, "").toLowerCase();
        const g = this.approved().find((a) => (want ? a.name.toLowerCase() === want || a.bundleId.toLowerCase() === want : this.current !== undefined && sameId(a.bundleId, this.current)));
        return g?.name ?? (this.grants.size === 1 ? this.approved()[0]!.name : undefined);
    }

    /** The app a call goes to: the one named, else the one last read or used, else the first running. */
    private pick(r: Running, name?: string): AppInfo {
        if (!this.grants.size) throw new DesktopError(NO_APPS);
        if (name) {
            const want = name.trim().replace(/\.app\/?$/i, "").toLowerCase();
            const app = r.apps.find((a) => a.name.toLowerCase() === want || a.alias?.toLowerCase() === want || a.bundleId.toLowerCase() === want);
            if (app) return app;
            const known = this.approved().find((g) => g.name.toLowerCase() === want || g.bundleId.toLowerCase() === want);
            throw new DesktopError(known ? `${known.name} isn't running: DesktopControl action=open starts it.` : `${name} isn't an app you may use: ask with DesktopControl action=request_access app=${name}.`);
        }
        const app = r.apps.find((a) => this.current !== undefined && sameId(a.bundleId, this.current)) ?? r.apps.find((a) => a.pid === r.front) ?? r.apps[0];
        if (!app) throw new DesktopError(`None of the apps you may use is running (${this.approved().map((g) => g.name).join(", ")}). DesktopControl action=open starts one.`);
        return app;
    }

    /** An approved app as an outline, with refs for DesktopAct, and a note when the person used it since the agent last looked. */
    async snapshot(name?: string): Promise<string> {
        return withHelper((h) => this.look(h, name), this.asker);
    }

    /** The app as an outline. `read`: what was just read (settle's last look), used rather than read again. */
    private async look(h: DesktopHelperLike, name?: string, read?: Read): Promise<string> {
        const r = read?.r ?? (await this.running(h));
        const app = read?.app ?? this.pick(r, name);
        const reply = read?.reply ?? (await call(h, { op: "look", pid: app.pid, pids: r.pids }));
        const tree = (reply.tree ?? {}) as DesktopNode & { truncated?: boolean };
        const o = outlineApp(tree, app.pid!, this.lastRef);
        const note = this.touched(h, reply) ? `\n${USED_NOTE}` : "";
        this.refs = o.refs;
        this.lastRef = o.lastRef;
        this.seen = { helper: h.pid, used: Number(reply.used ?? 0) };
        this.current = app.bundleId;
        const head = `Apps you may use: ${appList(r.apps)}${r.apps.length < this.grants.size ? `; not running: ${this.approved().filter((g) => !r.apps.some((a) => sameId(a.bundleId, g.bundleId))).map((g) => g.name).join(", ")}` : ""}.`;
        const big = tree.truncated ? "\n(The app has more than the outline could read: a screenshot shows the rest.)" : "";
        return `${head}${note}${big}\n${app.alias ? o.text.replace(/^App: .*/, `App: ${app.name}`) : o.text}`;
    }

    /**
     * Waits for an app's tree to stop changing (an animation, a page loading), at most `ms`. Returns the last read
     * once it's still, for the outline after an action.
     */
    private async settle(h: DesktopHelperLike, pid: number | undefined, ms = this.o.settleMs ?? 1500, signal?: AbortSignal): Promise<Read | undefined> {
        const end = Date.now() + ms;
        let before: string | undefined;
        await pause(Math.min(250, ms), signal);
        while (Date.now() < end) {
            const r = await this.running(h).catch(() => undefined);
            const app = r?.apps.find((a) => a.pid === pid) ?? (r ? this.pickQuietly(r) : undefined);
            if (!r || !app) return undefined;
            const reply = await call(h, { op: "look", pid: app.pid, pids: r.pids }).catch(() => undefined);
            if (!reply) return undefined;
            const tree = sameKeys(stripRead(reply.tree ?? null));
            if (tree === before) return { r, app, reply };
            before = tree;
            await pause(200, signal);
        }
        return undefined;
    }

    private pickQuietly(r: Running): AppInfo | undefined {
        try {
            return this.pick(r);
        } catch {
            return undefined;
        }
    }

    /**
     * Runs an action in an app. Every command it sends carries a token of its own, and the signal is checked before
     * each: Esc stops what hasn't gone yet, and the helper stops what's under way with that token (another session's
     * goes on). What the helper says when the person took over (in front) becomes the result. Returns what was done
     * and the app after it.
     */
    private act(signal: AbortSignal | undefined, where: Where | undefined, fn: (a: Acting) => Promise<string>, opts?: { changes?: boolean }): Promise<string> {
        return withHelper(async (h) => {
            const token = randomBytes(8).toString("hex");
            const cancel = () => h.cancel(token);
            signal?.addEventListener("abort", cancel, { once: true });
            let done: string;
            let pid: number | undefined;
            let before: string | undefined;
            let front = false;
            let how = "";
            let pressed: { x: number; y: number } | undefined;
            // An action in front borrows the front and the pointer: the person gets both back when it's done.
            let took = false;
            const back = async () => {
                if (took) await call(h, { op: "back" }).catch(() => undefined);
                took = false;
            };
            try {
                stopped(signal);
                const r = await this.running(h);
                if (!this.grants.size) throw new DesktopError(NO_APPS);
                if (!r.pids.length) throw new DesktopError(`None of the apps you may use is running (${this.approved().map((g) => g.name).join(", ")}). DesktopControl action=open starts one.`);
                const app = this.pick(r, where?.app);
                pid = app.pid;
                front = where?.front === true;
                // In front only once the background has been tried there and went nowhere: never as a first resort.
                const id = app.bundleId.toLowerCase();
                if (front && !this.stuck.has(id)) throw new DesktopError(FRONT_FIRST);
                this.stuck.delete(id);
                // In front, the app is brought there first: the real pointer and keys go to what's in front.
                if (front && r.front !== app.pid) {
                    took = true;
                    await call(h, { op: "open", bundleId: app.bundleId, front: true, borrow: true, token }, 30_000);
                }
                const send = (command: Record<string, unknown>, timeoutMs?: number) => {
                    stopped(signal);
                    return call(h, { ...command, pids: r.pids, token }, timeoutMs);
                };
                const a: Acting = {
                    h,
                    r,
                    app,
                    front,
                    send,
                    did: (p) => (pid = p),
                    was: (tree) => (before = sameKeys(stripRead(tree ?? null))),
                    went: (h, ref) => {
                        how = typeof h === "string" ? h : "";
                        pressed = ref && !EVENTS.has(how) ? ref : undefined;
                    },
                    quiet: () => (before = undefined),
                };
                // The app before the action, where the action didn't read it itself (a ref's look): one read more.
                if (!front && opts?.changes) {
                    const look = await call(h, { op: "look", pid: app.pid, pids: r.pids }).catch(() => undefined);
                    if (look) {
                        a.was(look.tree);
                        a.windows = windowsOf(look);
                    }
                }
                done = await fn(a);
                this.current = r.apps.find((x) => x.pid === pid)?.bundleId ?? app.bundleId;
            } catch (e) {
                const code = e instanceof DesktopError ? (e.code ?? "") : "";
                const [kind, count] = code.split(":");
                // Gone quiet: whatever it's still doing for this action stops.
                if (kind === "timeout") h.cancel(token);
                // Not when the person took over: they're in the app now, and it's theirs to leave.
                if (kind !== "human") await back();
                if (signal?.aborted || kind === "cancelled") throw new DesktopError("Interrupted by user.", "cancelled");
                const typed = count ? ` (${count} characters were typed.)` : "";
                if (kind === "human") {
                    // What it saw, so the agent knows where things are; the refs are new, the person's use is said.
                    const screen = await this.look(h).catch(() => "");
                    throw new DesktopError(`${front ? STOPPED : STOPPED_BACKGROUND}${typed}${screen ? `\n\n${screen}` : ""}`, "human");
                }
                if (kind === "watch") throw new DesktopError(`${(e as Error).message} ${WATCH_LINE}`, kind);
                // Nothing in the app takes it in the background: in front may.
                if (kind === "nofield" && this.current) this.stuck.add(this.current.toLowerCase());
                if (typed) throw new DesktopError(`${(e as Error).message}${typed}`, kind);
                throw e;
            } finally {
                signal?.removeEventListener("abort", cancel);
            }
            const read = await this.settle(h, pid, undefined, signal).catch(() => undefined);
            await back();
            // In the background an action can go nowhere (an app that takes events only in front): said, so the agent
            // doesn't go on as if it had.
            const same = !front && before !== undefined && read !== undefined && sameKeys(stripRead(read.reply.tree ?? null)) === before;
            const acted = read?.app.bundleId ?? this.current;
            // Only once the background's own mouse or keys went nowhere is the front allowed. An element pressed by its
            // ref has a mouse click at its place to try first, in the background still; text put in by value or a
            // command chosen has nothing the front would do differently.
            const events = EVENTS.has(how);
            if (same && acted && events) this.stuck.add(acted.toLowerCase());
            const screen = await this.look(h, undefined, read).catch((e) => `The app couldn't be read: ${(e as Error).message}`);
            return `${done}${same ? `\n${events ? UNCHANGED : pressed ? UNCHANGED_PRESSED : UNCHANGED_PLAIN}` : ""}\n\n${screen}`;
        }, this.asker);
    }

    /**
     * Where a ref or a point is. A ref is used up by its use, and looked for again first: it's refused, with the app as
     * it is now, when what it stood for isn't there any more, or the person clicked, typed or scrolled in the app since
     * the agent looked. (A helper started since couldn't watch: what's there decides alone.)
     */
    private async at(a: Acting, target: Target): Promise<Place> {
        if (target.ref === undefined) {
            if (typeof target.x !== "number" || typeof target.y !== "number") throw new DesktopError("Give a ref, or both x and y.");
            const p = this.onScreen(a, target.x, target.y);
            return { ...p, name: `${Math.round(target.x)},${Math.round(target.y)}`, pid: a.app.pid! };
        }
        const key = target.ref.replace(/^\[|\]$/g, "");
        const ref = this.refs.get(key);
        if (!ref) throw new DesktopError(`There's no ref ${target.ref} in the last snapshot. Take a new one with DesktopSnapshot.`);
        this.refs = new Map();
        const now = await a.send({ op: "look", pid: ref.pid }).catch((e: Error) => {
            if (e instanceof DesktopError && e.code === "cancelled") throw e;
            return undefined;
        });
        if (this.touched(a.h, now)) throw new DesktopError(`Not done: ${target.ref} may not be what it was.\n\n${await this.look(a.h)}`);
        const tree = now?.tree as DesktopNode | undefined;
        if (tree) a.was(tree);
        const still = tree ? refStill(ref, tree) : undefined;
        if (still === undefined) throw new DesktopError(`Not done: ${target.ref} isn't there any more: the app has changed.\n\n${await this.look(a.h)}`);
        a.did(ref.pid);
        return { x: ref.x, y: ref.y, name: `${JSON.stringify(still.name)} [${target.ref}]`, pid: ref.pid, ref, ...(still.n !== undefined && tree?.gen !== undefined ? { node: still.n, gen: tree.gen } : {}) };
    }

    /**
     * A place in the agent's last screenshot of the app, as a point on the screen: the picture's top left then, moved
     * with the window if that has moved since. Refused without a picture, or outside it.
     */
    private onScreen(a: Acting, x: number, y: number): { x: number; y: number } {
        const shot = this.shots.get(a.app.bundleId.toLowerCase());
        if (!shot) throw new DesktopError(noShot(a.app.name));
        if (x < 0 || y < 0 || x >= shot.width || y >= shot.height) throw new DesktopError(`Not done: ${Math.round(x)},${Math.round(y)} isn't in your last screenshot of ${a.app.name}, which is ${shot.width}×${shot.height}.`);
        const now = shot.anchor ? a.windows?.get(shot.anchor.n) : undefined;
        const [dx, dy] = now && shot.anchor ? [now[0] - shot.anchor.x, now[1] - shot.anchor.y] : [0, 0];
        return { x: shot.x + dx + x, y: shot.y + dy + y };
    }

    /** What names a place to the helper: in front a point, in the background the app and (from a ref) the element. */
    private place(a: Acting, p: Place): Record<string, unknown> {
        if (a.front) return { front: true, x: p.x, y: p.y };
        return { pid: p.pid, x: p.x, y: p.y, ...(p.node !== undefined ? { node: p.node, gen: p.gen } : {}) };
    }

    /** `mouse`: an element named by ref is clicked at its place with the mouse, not used through accessibility. */
    async click(target: Target, o: { button?: "left" | "right"; count?: number; mouse?: boolean } = {}, signal?: AbortSignal, where?: Where): Promise<string> {
        const byMouse = target.ref === undefined || o.mouse === true;
        return this.act(signal, where, async (a) => {
            const found = await this.at(a, target);
            const p: Place = o.mouse === true ? { ...found, node: undefined, gen: undefined } : found;
            const r = await a.send({ op: "click", ...this.place(a, p), button: o.button ?? "left", count: o.count ?? 1 });
            // A field in a window behind the one the person is in isn't given the focus (it would come forward): it's
            // there to type into, and nothing was meant to change.
            if (r.how === "found") {
                a.quiet();
                return `${target.ref !== undefined ? `${p.name} is` : `There's a field at ${p.name}`} there to type into (action=type with ${target.ref !== undefined ? "its" : "the field's"} ref). It wasn't given the focus: the user is in another window of this app.`;
            }
            a.went(r.how, target.ref !== undefined ? { x: p.x, y: p.y } : undefined);
            // A place is told back as what was there: a click that landed on something else shows at once.
            const there = target.ref === undefined && typeof r.on === "string" && r.on ? `, on ${r.on}` : "";
            return `${o.button === "right" ? "Right-clicked" : o.count === 2 ? "Double-clicked" : "Clicked"} ${p.name}${there}${o.mouse === true && target.ref !== undefined ? " with the mouse" : ""}.${r.unsure === true ? UNSURE : ""}`;
        }, { changes: byMouse });
    }

    async drag(from: Target, to: { x: number; y: number }, durationMs = 300, signal?: AbortSignal, where?: Where): Promise<string> {
        return this.act(signal, where, async (a) => {
            const p = await this.at(a, from);
            const end = this.onScreen(a, to.x, to.y);
            const r = await a.send({ op: "drag", ...(a.front ? { front: true } : { pid: p.pid }), x: p.x, y: p.y, toX: end.x, toY: end.y, durationMs }, durationMs + 10_000);
            a.went(r.how);
            return `Dragged from ${p.name} to ${Math.round(to.x)},${Math.round(to.y)}.`;
        }, { changes: from.ref === undefined });
    }

    async scroll(target: Target, direction: "up" | "down" | "left" | "right", amount = 5, signal?: AbortSignal, where?: Where): Promise<string> {
        return this.act(signal, where, async (a) => {
            let p: { x: number; y: number; name: string; pid: number };
            if (target.ref !== undefined || typeof target.x === "number") p = await this.at(a, target);
            else {
                // The middle of the app's first window.
                const look = await a.send({ op: "look", pid: a.app.pid });
                const f = ((look.tree as DesktopNode | undefined)?.children ?? []).find((n) => n.role === "AXWindow" && n.frame?.length === 4 && !n.minimized)?.frame;
                if (!f) throw new DesktopError(`${a.app.name} has no window to scroll.`);
                p = { x: f[0]! + f[2]! / 2, y: f[1]! + f[3]! / 2, name: "the window", pid: a.app.pid! };
            }
            const lines = Math.max(1, Math.min(50, Math.round(amount)));
            // Wheel lines: positive moves the content down (shows what's above).
            const dy = direction === "up" ? lines : direction === "down" ? -lines : 0;
            const dx = direction === "left" ? lines : direction === "right" ? -lines : 0;
            const r = await a.send({ op: "scroll", ...(a.front ? { front: true } : { pid: p.pid }), x: p.x, y: p.y, dx, dy });
            a.went(r.how);
            return `Scrolled ${direction} ${lines} lines at ${p.name}.`;
        }, { changes: target.ref === undefined });
    }

    async type(text: string, o: { ref?: string; submit?: boolean; clear?: boolean } = {}, signal?: AbortSignal, where?: Where): Promise<string> {
        return this.act(signal, where, async (a) => {
            let into = "";
            let secure = false;
            let p: Place | undefined;
            if (o.ref !== undefined) {
                p = await this.at(a, { ref: o.ref });
                // Emptying is for a text field; anywhere else it may do something else (in Calculator, select-all and
                // delete removes a digit).
                if (o.clear && p.ref && !p.ref.editable) throw new DesktopError(`Not done: clear empties a text field, and ${p.name} isn't one. Type without clear, or clear it the app's own way.`);
                secure = Boolean(p.ref?.secure);
                into = ` into ${p.name}`;
            }
            if (a.front) {
                if (p) {
                    await a.send({ op: "click", front: true, x: p.x, y: p.y, button: "left", count: 1 });
                    await pause(150, signal);
                }
                if (o.clear) {
                    await a.send({ op: "press", front: true, key: "a", modifiers: ["cmd"] });
                    await a.send({ op: "press", front: true, key: "backspace", modifiers: [] });
                }
                if (text) await a.send({ op: "type", front: true, text }, 20_000 + text.length * 60);
                if (o.submit) await a.send({ op: "press", front: true, key: "enter", modifiers: [] });
            } else {
                const r = await a.send({ op: "type", pid: p?.pid ?? a.app.pid, ...(p?.node !== undefined ? { node: p.node, gen: p.gen } : {}), text, clear: o.clear === true, submit: o.submit === true }, 20_000 + text.length * 60);
                // Enter is a key, however the text went in.
                a.went(o.submit ? "keys" : r.how);
            }
            const what = secure ? `${[...text].length} characters` : JSON.stringify(text.length > 200 ? `${text.slice(0, 200)}…` : text);
            return !text && o.clear ? `Cleared${into || " the field"}.` : `Typed ${what}${into}${o.submit ? " and pressed Enter" : ""}.`;
        }, { changes: o.ref === undefined });
    }

    async press(key: string, modifiers: string[] = [], signal?: AbortSignal, where?: Where): Promise<string> {
        const k = parseKey(key, modifiers);
        if (typeof k === "string") throw new DesktopError(k);
        return this.act(signal, where, async (a) => {
            const r = await a.send({ op: "press", ...(a.front ? { front: true } : { pid: a.app.pid }), key: k.key, modifiers: k.modifiers });
            a.went(r.how);
            const chose = r.how === "menu" && typeof r.item === "string" && r.item ? ` (${r.item})` : "";
            return `Pressed ${key}${modifiers.length ? ` with ${modifiers.join("+")}` : ""}${chose}.${r.unsure === true ? UNSURE : ""}`;
        }, { changes: true });
    }

    /** A menu path as the agent writes it ("File > Export", "File → Export") in parts. */
    private static parts(path: string): string[] {
        return path.split(/\s*>\s*|\s*→\s*/).map((s) => s.trim()).filter(Boolean);
    }

    /**
     * What's in one of the app's menus, by its path ("File > Export"; none: the menus themselves). Nothing opens on
     * the screen, so it works wherever the app is, and it changes nothing.
     */
    async menu(path: string, signal?: AbortSignal, where?: Where): Promise<string> {
        const parts = DesktopSession.parts(path);
        return withHelper(async (h) => {
            stopped(signal);
            const r = await this.running(h);
            const app = this.pick(r, where?.app);
            const listed = await call(h, { op: "menu", pid: app.pid, pids: r.pids, path: parts });
            this.current = app.bundleId;
            const items = (listed.items as MenuItem[] | undefined) ?? [];
            if (parts.length && !items.length) return `${parts.join(" > ")} is a command in ${app.name}, not a menu: choose it with action=choose.`;
            return `${parts.length ? `${parts.join(" > ")} in ${app.name}` : `${app.name}'s menus`}:\n${menuLines(items) || "(empty)"}`;
        }, this.asker);
    }

    /** Chooses a menu command by its path ("File > Export > PDF"), by its item: the menu doesn't open on the screen. */
    async choose(path: string, signal?: AbortSignal, where?: Where): Promise<string> {
        const parts = DesktopSession.parts(path);
        if (!parts.length) throw new DesktopError("choose needs path, like File > Save.");
        return this.act(signal, where, async (a) => {
            const r = await a.send({ op: "menu", pid: a.app.pid, path: parts, pick: true });
            // A menu, not a command: nothing was chosen, and what it holds is said.
            if (typeof r.picked !== "string") throw new DesktopError(`Not done: ${parts.join(" > ")} is a menu, not a command. It has:\n${menuLines((r.items as MenuItem[] | undefined) ?? [])}`);
            return `Chose ${parts.slice(0, -1).concat(r.picked).join(" > ")}.${r.unsure === true ? UNSURE : ""}`;
        });
    }

    /** Waits for text to show in an app (or for it to be still), at most `timeoutMs`. */
    async waitFor(text: string | undefined, timeoutMs = 10_000, signal?: AbortSignal, where?: Where): Promise<string> {
        const limit = Math.max(500, Math.min(60_000, timeoutMs));
        return withHelper(async (h) => {
            if (!text) {
                const r = await this.running(h);
                await this.settle(h, this.pick(r, where?.app).pid, limit, signal);
                return `The app is still.\n\n${await this.look(h, where?.app)}`;
            }
            const want = text.toLowerCase();
            const end = Date.now() + limit;
            while (true) {
                const r = await this.running(h);
                const app = this.pick(r, where?.app);
                const reply = await call(h, { op: "look", pid: app.pid, pids: r.pids });
                const o = outlineApp((reply.tree ?? {}) as DesktopNode, app.pid!, this.lastRef);
                if (o.texts.some((t) => t.toLowerCase().includes(want))) return `"${text}" is showing.\n\n${await this.look(h, where?.app)}`;
                if (Date.now() >= end) return `"${text}" didn't show in ${Math.round(limit / 1000)} seconds.\n\n${await this.look(h, where?.app)}`;
                await pause(400, signal);
            }
        }, this.asker);
    }

    /** An approved app's windows (the one named, else the one last read or used), and nothing else on the screen. */
    async screenshot(name?: string): Promise<{ png: Uint8Array; x: number; y: number; width: number; height: number; apps: string }> {
        return withHelper(async (h) => {
            const r = await this.running(h);
            if (!this.grants.size) throw new DesktopError(NO_APPS);
            if (!r.pids.length) throw new DesktopError("None of the apps you may use is running.");
            const app = this.pick(r, name);
            const shot = await call(h, { op: "screenshot", pids: [app.pid] }, 20_000);
            this.current = app.bundleId;
            const anchor = Array.isArray(shot.anchor) && shot.anchor.length === 3 ? { n: Number(shot.anchor[0]), x: Number(shot.anchor[1]), y: Number(shot.anchor[2]) } : undefined;
            this.shots.set(app.bundleId.toLowerCase(), { x: Number(shot.x), y: Number(shot.y), width: Number(shot.width), height: Number(shot.height), ...(anchor ? { anchor } : {}) });
            return { png: new Uint8Array(Buffer.from(String(shot.png), "base64")), x: Number(shot.x), y: Number(shot.y), width: Number(shot.width), height: Number(shot.height), apps: app.name };
        }, this.asker);
    }

    dispose() {
        this.refs = new Map();
    }
}

interface MenuItem {
    title: string;
    disabled?: boolean;
    checked?: boolean;
    shortcut?: string;
    menu?: boolean;
}

const menuLines = (items: MenuItem[]) => items.map((i) => `- ${i.title}${i.menu ? " >" : ""}${i.checked ? " (checked)" : ""}${i.disabled ? " (disabled)" : ""}${i.shortcut ? `  ${i.shortcut}` : ""}`).join("\n");

/** A tree without what differs from read to read of the same app: each element's number, and the read's. */
function stripRead(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(stripRead);
    if (!v || typeof v !== "object") return v;
    const o: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) if (k !== "n" && k !== "gen" && k !== "mine" && k !== "covered") o[k] = stripRead(x);
    return o;
}

// ---------------------------------------------------------------------------

const MODIFIERS: Record<string, string> = { meta: "cmd", cmd: "cmd", command: "cmd", control: "ctrl", ctrl: "ctrl", alt: "alt", option: "alt", opt: "alt", shift: "shift" };
const KEYS: Record<string, string> = {
    enter: "enter",
    return: "enter",
    tab: "tab",
    space: "space",
    backspace: "backspace",
    delete: "delete",
    escape: "escape",
    esc: "escape",
    arrowup: "arrowup",
    up: "arrowup",
    arrowdown: "arrowdown",
    down: "arrowdown",
    arrowleft: "arrowleft",
    left: "arrowleft",
    arrowright: "arrowright",
    right: "arrowright",
    home: "home",
    end: "end",
    pageup: "pageup",
    pagedown: "pagedown",
};
for (let i = 1; i <= 12; i++) KEYS[`f${i}`] = `f${i}`;

/** A key as the agent names it ("Enter", "Meta+Shift+Z", "a") and the modifiers it lists, as the helper takes them; or why not. */
export function parseKey(key: string, modifiers: string[] = []): { key: string; modifiers: string[] } | string {
    // "+" is a key too: "Meta++".
    const plus = key === "+" || key.endsWith("++");
    const parts = (plus ? key.slice(0, -1) : key).split("+").filter(Boolean);
    const last = plus ? "+" : (parts.pop() ?? "");
    const mods = new Set<string>();
    for (const m of [...parts, ...modifiers]) {
        const v = MODIFIERS[m.trim().toLowerCase()];
        if (!v) return `Unknown modifier "${m}": use Control, Shift, Alt or Meta.`;
        mods.add(v);
    }
    const named = KEYS[last.trim().toLowerCase()];
    if (named) return { key: named, modifiers: [...mods] };
    // A letter is its key, whatever its case: Shift is a modifier ("Meta+S" is Command-S).
    if ([...last].length === 1) return { key: /^[A-Z]$/.test(last) ? last.toLowerCase() : last, modifiers: [...mods] };
    return `Unknown key "${last}": use a character, or Enter, Tab, Space, Backspace, Delete, Escape, the arrows, Home, End, PageUp, PageDown or F1 to F12.`;
}

function stopped(signal?: AbortSignal) {
    if (signal?.aborted) throw new DesktopError("Interrupted by user.", "cancelled");
}

async function pause(ms: number, signal?: AbortSignal): Promise<void> {
    stopped(signal);
    await new Promise<void>((resolve) => {
        const t = setTimeout(done, ms);
        function done() {
            clearTimeout(t);
            signal?.removeEventListener("abort", done);
            resolve();
        }
        signal?.addEventListener("abort", done, { once: true });
    });
    stopped(signal);
}
