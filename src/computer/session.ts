// One session's use of the user's Mac: which app and window it works in, the outline it was last given (refs are
// good while what they stand for is there), and what went wrong in words the model can act on.

import { redact } from "../util/redact";
import { outlineDiff } from "../browser/diff";
import { neverUsed, rememberApp, type AppIdentity } from "./apps";
import { askForAccess, callHelper, computerAccess, ComputerError, controlName, HELPER_NAME, helperRun, tellHelper, type ComputerAccess, type Reply } from "./helper";
import { nodeName, outlineText, type OutlineNode } from "./outline";
import { Settling, STARTS_MS, type Look } from "./settle";

export { ComputerError };

export interface OpenApp extends AppIdentity {
    pid: number;
}

interface WindowInfo {
    id: number;
    title: string;
    minimized: boolean;
}

interface Seen {
    window: number;
    text: string;
    nodes: Map<string, OutlineNode>;
    look: Look;
    windows: WindowInfo[];
    /** The helper it came from (helperRun). */
    run: number;
    /** The model was given it, so what changes can be told against it. */
    told: boolean;
    /** Where text looked for is, when it's scrolled out of view: the ref it's in ("" for the window), and which way. */
    found?: { in: string; side: string };
}

/** Who is using an app, so two sessions don't work against each other in it. A session's own sub-agents aren't others. */
const users = new Map<number, { by: Set<ComputerSession>; session: object; at: number }>();
/** A turn's end frees its apps (letGo). This is for one that never says so. */
const IN_USE_MS = 10 * 60_000;

/** The longest side of a screenshot: beyond this, providers scale pictures down themselves, and places in them move. */
const SHOT_SIDE = 1400;
const SHOT_PIXELS = 1_150_000;

const CAVVY_PAGE = "That window shows Cavvy's own page, where the user answers agents: agents can't use it.";

const GONE = "That window has been closed, so nothing was done. Take a new snapshot, without window.";

interface Off {
    ref: string;
    sides: string[];
}

/** Which parts have more out of view, and which way: one with a ref can be read whole by it. */
function outOfView(off: Off[], nodes: Map<string, OutlineNode>): string {
    const parts = off.filter((o) => nodes.has(o.ref)).slice(0, 5);
    const rest = off.find((o) => !o.ref);
    const said = [...(rest ? [`the window ${rest.sides.join(" and ")}`] : []), ...parts.map((o) => `${nodeName(nodes.get(o.ref)!)} [${o.ref}] ${o.sides.join(" and ")}`)];
    return `(More is scrolled out of view${said.length ? `: ${said.join("; ")}` : ""}.${parts.length ? " A part's ref gives all of it." : ""})`;
}

let counter = 0;

const CHOOSABLE = new Set(["AXMenuItem", "AXButton", "AXLink", "AXCheckBox", "AXRadioButton"]);
/** What can be chosen in the menus and lists among what's new in a window: never a heading there, or something else of that name. */
function inMenus(nodes: OutlineNode[], from: Map<string, OutlineNode>): OutlineNode[] {
    const out: OutlineNode[] = [];
    let box = Infinity, list = false;
    for (const n of nodes) {
        if (n.depth <= box) box = Infinity;
        if (from.has(n.ref)) continue;
        // A list's options come as plain text.
        if (n.label && (n.role === "AXMenuItem" || (box !== Infinity && (CHOOSABLE.has(n.role) || n.opens || (list && n.role === "AXStaticText"))))) out.push(n);
        if (box === Infinity && (n.role === "AXMenu" || n.role === "AXList")) [box, list] = [n.depth, n.role === "AXList"];
    }
    return out;
}

/** Between two reads of a window that's being watched. */
const AGAIN_MS = 40;
/** How long an action that shows at once, if at all, is given to: what's typed, a scroll. */
const AT_ONCE_MS = 250;
/** A pause right after an action whose change was already given ends this soon, when nothing more comes. */
const NO_MORE_MS = 1000;

const MENU_SHUT = "A menu opened and was closed again. To choose in it, do the same with menu, the item's name: any name lists what it has.";

const USED = "The user has used this window since you last looked.";
const USED_SINCE = "The user has used this window since you last looked, so nothing was done. Take a new snapshot and go on from what it shows. If they keep using it, leave it to them and say so.";

export class ComputerSession {
    private readonly id = `s${++counter}-${process.pid}`;
    private seen = new Map<number, Seen>();
    /** How large each window's last screenshot was beside it: places are in its pixels, also once the window is resized or on another screen. */
    private shots = new Map<number, number>();
    /** The refs the model was given, and by which helper: another one's start from e1 again. */
    private given = { run: 0, refs: new Set<string>() };
    private used = false;
    /** What was in parts of windows read by their ref, out of view too: as good to act on. A helper gives each ref once. */
    private parts = { run: 0, nodes: new Map<string, OutlineNode>() };

    /** `session`: the one this is a sub-agent's part of (fork). */
    constructor(private readonly session: object = {}) {}

    /** For a sub-agent: the session's apps, with windows, refs and marks of its own. */
    fork(): ComputerSession {
        return new ComputerSession(this.session);
    }

    /** Windows the user has used since the model last saw them, until it's told. */
    private touched = new Set<number>();
    /** The window the last outline that said so is of. */
    private telling?: number;
    /** Asks the user for a macOS permission that's missing, and waits for it: false when they won't, or no one's there. */
    askAccess?: (missing: keyof ComputerAccess, signal: AbortSignal) => Promise<boolean>;

    private line: Promise<unknown> = Promise.resolve();
    /** Runs one call once those before it are done. */
    inTurn<T>(fn: () => Promise<T>): Promise<T> {
        const mine = this.line.then(fn, fn);
        this.line = mine.catch(() => undefined);
        return mine;
    }

    private async call(command: Reply, signal?: AbortSignal): Promise<Reply> {
        this.used = true;
        try {
            return await callHelper({ ...command, session: this.id }, signal);
        } catch (e) {
            if ((e as Error).message !== "LOCKED") throw e;
            throw new ComputerError("The Mac's screen is locked, and its apps can't be used until the user unlocks it. Trying again won't help: go on with what doesn't need them, or end your turn and say so.");
        }
    }

    /** The app a name or bundle id means, running or not; remembered for the permission rules. */
    async find(app: string): Promise<AppIdentity & { pid?: number }> {
        let r: Reply;
        try {
            r = await callHelper({ cmd: "find", app: app.trim() });
        } catch (e) {
            throw (e as Error).message === "NO_APP" ? new ComputerError(`There's no app called ${JSON.stringify(app)} on this Mac.`) : e;
        }
        if (Array.isArray(r.near)) throw new ComputerError(`There's no app called ${JSON.stringify(app)} on this Mac. There is: ${r.near.join(", ")}.`);
        const found = { name: String(r.name), bundleId: String(r.bundleId), ...(typeof r.pid === "number" ? { pid: r.pid } : {}) };
        const id = { name: found.name, bundleId: found.bundleId, ...(r.host ? { host: true } : {}) };
        rememberApp(app, id);
        return { ...found, ...id };
    }

    async apps(): Promise<string> {
        const r = await callHelper({ cmd: "apps" });
        const list = (r.apps as { name: string; bundleId: string; front: boolean; host?: boolean }[]).filter((a) => !neverUsed(a));
        return `Apps open on this Mac:\n${list.map((a) => `- ${a.name} (${a.bundleId})${a.front ? " — in front: the user is using it" : ""}`).join("\n")}`;
    }

    /** Makes sure macOS lets the helper do this, asking the user when it doesn't. */
    async allowed(what: keyof ComputerAccess, signal: AbortSignal): Promise<void> {
        if ((await computerAccess())[what]) return;
        if (this.askAccess && (await this.askAccess(what, signal))) return;
        const page = what === "control" ? controlName() : "Screen & System Audio Recording";
        throw new ComputerError(`macOS doesn't let Cavvy ${what === "control" ? "use other apps" : "take pictures of windows"} yet. Ask the user to turn on "${HELPER_NAME}" in System Settings > Privacy & Security > ${page}${what === "screen" ? ". Everything else works without it: go on with outlines." : "."}`);
    }

    /** Runs what needs a macOS permission, and once more after the user has given it. */
    private async withAccess<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
        for (let tries = 0; ; tries++) {
            try {
                return await fn();
            } catch (e) {
                const what = (e as Error).message === "NO_CONTROL" ? "control" : (e as Error).message === "NO_SCREEN" ? "screen" : undefined;
                if (!what || tries >= 2) throw e;
                await this.allowed(what, signal);
            }
        }
    }

    private claim(app: OpenApp) {
        const by = users.get(app.pid);
        if (by && by.session !== this.session && Date.now() - by.at < IN_USE_MS) throw new ComputerError(`Another session is using ${app.name} now. Try again once its turn is over.`);
        // Freed once the session and each sub-agent that used it have let go.
        users.set(app.pid, { by: (by?.session === this.session ? by.by : new Set<ComputerSession>()).add(this), session: this.session, at: Date.now() });
    }

    /** Opens the app behind the user's windows, or a window of it when it has none. */
    async open(app: AppIdentity, o: { file?: string; window?: string }, signal: AbortSignal): Promise<OpenApp> {
        // Another session's before anything is opened in it.
        const { pid } = await this.find(app.bundleId);
        if (pid !== undefined) this.claim({ ...app, pid });
        // The window to bring back, if it's minimized: the one named, or the one it was in, unless a file opens another.
        const window = o.window || o.file || pid === undefined ? undefined : this.seen.get(pid)?.window;
        const r = await this.withAccess(signal, () => this.call({ cmd: "open", bundleId: app.bundleId, ...(o.file ? { file: o.file } : {}), ...(window ? { window } : {}), ...(o.window && !o.file ? { title: o.window } : {}) }, signal));
        const opened = { ...app, pid: Number(r.pid) };
        this.seen.delete(opened.pid);
        this.claim(opened);
        return opened;
    }

    private windowOf(app: OpenApp, title: string | undefined): number | undefined {
        const seen = this.seen.get(app.pid);
        if (!title) return seen?.window;
        const windows = seen?.windows ?? [];
        const l = title.toLowerCase();
        const w = windows.find((x) => x.title.toLowerCase() === l) ?? windows.find((x) => x.title.toLowerCase().includes(l));
        if (!w) throw new ComputerError(`${app.name} has no window called ${JSON.stringify(title)}. It has: ${windows.map((x) => JSON.stringify(x.title)).join(", ") || "none seen yet (take a snapshot without window first)"}.`);
        return w.id;
    }

    private async read(app: OpenApp, window: number | undefined, o: { window?: string; only?: boolean; aim?: boolean; find?: string }, signal: AbortSignal): Promise<Reply> {
        const go = (id?: number) => this.withAccess(signal, () => this.call({ cmd: "snapshot", pid: app.pid, ...(id ? { window: id } : {}), ...(o.aim ? { aim: true } : {}), ...(o.find ? { find: o.find } : {}) }, signal));
        try {
            return await go(window);
        } catch (e) {
            // The window it worked in was closed (a dialog answered, say): the one the app has now. Not for one asked for by name.
            if ((e as Error).message === "That window is gone." && !o.window && !o.only) return go();
            if ((e as Error).message === "That window is gone.") throw new ComputerError(GONE);
            if ((e as Error).message === "CAVVY_PAGE") throw new ComputerError(CAVVY_PAGE);
            if ((e as Error).message === "NO_WINDOW") throw new ComputerError(`${app.name} has no window open. Open one with action open, or from its menus.`);
            throw e;
        }
    }

    /** Reads the app's window, for the model or on the way there. `between`: a read the model doesn't get; `aim`: one made only to act in that window; `find`: text to look for out of view too (whereIs); `only`: that window, and no other when it's gone. */
    private async look(app: OpenApp, o: { window?: string; only?: boolean; between?: boolean; aim?: boolean; find?: string }, signal: AbortSignal): Promise<{ r: Reply; now: Seen; left: number }> {
        this.claim(app);
        // Its windows aren't known yet: a first look says which there are.
        if (o.window && !this.seen.has(app.pid)) await this.look(app, { between: true, aim: o.aim }, signal);
        const r = await this.read(app, this.windowOf(app, o.window), o, signal);
        const nodes = r.nodes as OutlineNode[], { text, left } = outlineText(nodes);
        const now: Seen = {
            window: Number(r.window),
            text,
            nodes: new Map(nodes.map((n) => [n.ref, n])),
            look: { nodes, ...(typeof r.reload === "string" ? { reload: r.reload } : {}), ...(typeof r.page === "number" ? { page: r.page } : {}) },
            windows: r.windows as WindowInfo[],
            run: helperRun(),
            told: !o.between,
            ...((r.found as Reply | undefined)?.side ? { found: r.found as Seen["found"] } : {}),
        };
        this.seen.set(app.pid, now);
        if (r.used) this.touched.add(now.window);
        if (r.shut) this.shut = true;
        return { r, now, left };
    }

    /** What the model is told of a read. `before`: what it last saw, for only what changed since, where that's shorter. */
    private tell(app: OpenApp, { r, now, left }: { r: Reply; now: Seen; left: number }, before: Seen | undefined, diff: boolean): string {
        now.told = true;
        const same = before && before.window === now.window;
        const head = [`${app.name}, window ${JSON.stringify(r.title || "(no title)")}${r.front ? ". The user has this app in front" : ""}`];
        if (before && !same && diff) head.push("This is another window than before.");
        if (this.touched.has(now.window)) {
            head.push(USED);
            this.telling = now.window;
        }
        if (this.shut) head.push(MENU_SHUT);
        this.shut = false;
        if (r.under) head.push("Another window of the app covers it whole, so a page in it may be missing or old here.");
        if (r.minimized) head.push("It's minimized: open brings it back.");
        const others = now.windows.filter((w) => w.id !== now.window && w.title);
        if (others.length) head.push(`Its other windows: ${others.map((w) => JSON.stringify(w.title)).join(", ")}.`);
        const changed = diff && same ? outlineDiff(before.text, now.text, { once: true }) : undefined;
        if (!changed && (r.menus as string[]).length) head.push(`Menus: ${(r.menus as string[]).join(", ")}.`);
        const tail: string[] = [];
        if (!changed && (left || r.cut)) tail.push("… There's more than fits here: scroll, or read one part with its ref.");
        else if (!changed && Number(r.hidden)) tail.push(outOfView((r.off as Off[]) ?? [], now.nodes));
        const body = changed?.replace("The page's outline", "The outline") ?? (now.text || "(The window's content can't be read as text. Take a screenshot, and act at x and y.)");
        return redact([...head, "", body, ...tail].join("\n"));
    }

    /** The app's window as text. */
    async snapshot(app: OpenApp, o: { window?: string }, signal: AbortSignal): Promise<string> {
        const before = this.seen.get(app.pid);
        this.showed = undefined;
        return this.tell(app, await this.look(app, o, signal), before, false);
    }

    /** The app whose last action's result had something change: a pause right after it has less to wait for. */
    private showed?: number;
    /** A menu was closed that nobody has been told of yet. */
    private shut = false;

    /** Reads the window again and again until `end` says so, and gives the last read. */
    private async watch(app: OpenApp, o: { window?: string; find?: string; aim?: boolean; latest?: boolean }, signal: AbortSignal, end: (now: Seen) => boolean) {
        for (let window = o.window; ; window = undefined) {
            // Named once: its title can change while it's watched.
            // The app's window as it is by now: a file's can come after the first look.
            if (o.latest) this.seen.delete(app.pid);
            const read = await this.look(app, { ...o, window, between: true, ...(o.window ? { only: true } : {}) }, signal);
            if (end(read.now)) return read;
            await Bun.sleep(AGAIN_MS);
            if (signal.aborted) throw new ComputerError("Interrupted by user.");
        }
    }

    /**
     * What an action changed, read once the window is done with it (Settling). `atOnce`: it shows at once, or not at all;
     * `opened`: the app was just opened, on the window called that.
     */
    async settled(app: OpenApp, o: { atOnce?: boolean; opened?: { window?: string; file?: boolean } }, signal: AbortSignal): Promise<string> {
        const before = this.seen.get(app.pid), from = Date.now();
        const s = new Settling(app.pid, before?.look, from);
        const last = await this.watch(app, { latest: Boolean(o.opened) }, signal, (now) => {
            const t = Date.now();
            s.take(now.look, t);
            return s.done(t, o.atOnce ? AT_ONCE_MS : STARTS_MS) && (!o.opened?.file || t - from >= STARTS_MS);
        });
        this.showed = s.changed && !s.unfinished ? app.pid : undefined;
        if (o.opened) return this.tell(app, o.opened.window ? await this.look(app, o.opened, signal) : last, undefined, false);
        const text = this.tell(app, last, before?.told ? before : undefined, Boolean(before?.told));
        return s.unfinished ? `${text}\n\n(It's still loading.)` : text;
    }

    /**
     * Waits for text to show (or be found out of view), or without any, for the window to change and be still. `ms` is
     * the longest. Gives what changed since the model last saw it.
     */
    async wait(app: OpenApp, o: { window?: string; text?: string; ms: number }, signal: AbortSignal): Promise<{ text: string; missed: boolean; away?: string; early: boolean }> {
        const before = this.seen.get(app.pid), from = Date.now(), until = from + o.ms;
        const shown = this.showed === app.pid && !o.window, none = shown ? Math.min(NO_MORE_MS, o.ms) : o.ms;
        // Never looked at: what changes from here on.
        let s = before && new Settling(app.pid, before.look, from, shown ? "none" : "any");
        this.showed = undefined;
        let turned = !o.window;
        let missed = false, away: string | undefined, early = false;
        const last = await this.watch(app, { window: o.window, find: o.text }, signal, (now) => {
            const t = Date.now();
            if (o.text) {
                const want = o.text.toLowerCase(), has = (t?: string) => Boolean(t?.toLowerCase().includes(want));
                // In what the window says, not in what's said of it here.
                const shows = now.look.nodes.some((n) => has(n.label) || has(n.value));
                away = shows ? undefined : this.whereIs(app);
                missed = !shows && !away;
                return !missed || t >= until;
            }
            // Another window than the last: what changes in it, not what's different about it.
            if (!s || (before && before.window !== now.window && !turned)) s = new Settling(app.pid, now.look, from, "any");
            turned = true;
            s.take(now.look, t);
            early = t < until && s.done(t, none);
            return early || t >= until;
        });
        const told = before?.told ? before : undefined;
        return { text: this.tell(app, last, told, Boolean(told)), missed, away, early: early && !s?.changed };
    }

    /** All the text of one element. */
    async textOf(app: OpenApp, ref: string, signal: AbortSignal): Promise<string> {
        this.claim(app);
        const r = await this.command(app, { cmd: "snapshot", ref }, signal);
        if (Array.isArray(r.nodes)) {
            const nodes = r.nodes as OutlineNode[], { text, left } = outlineText(nodes);
            // Its refs are good to act on, out of view or not.
            if (this.parts.run !== helperRun() || this.parts.nodes.size > 5000) this.parts = { run: helperRun(), nodes: new Map() };
            for (const n of nodes) this.parts.nodes.set(n.ref, n);
            return redact(`${text}${left || r.cut ? "\n… There's more than fits here: read a smaller part with its ref." : ""}`);
        }
        if (r.secure) return `password field ${JSON.stringify(redact(String(r.label)))} (${r.filled ? "filled in" : "looks empty"}; what's in it isn't shown)`;
        const text = String(r.text);
        return redact(`${nodeName({ role: String(r.role), label: String(r.label) })}${Number(r.length) > text.length ? `, its first ${text.length} of ${String(r.length)} characters` : ""}:\n${text || "(no text)"}`);
    }

    async screenshot(app: OpenApp, window: string | undefined, signal: AbortSignal): Promise<{ png: string; width: number; height: number; scale: number }> {
        this.claim(app);
        if (window || !this.seen.has(app.pid)) await this.look(app, { window, between: true }, signal);
        // Another read of the app may move `seen` on meanwhile.
        const id = this.seen.get(app.pid)!.window;
        const r = await this.command(app, { cmd: "screenshot", side: SHOT_SIDE, pixels: SHOT_PIXELS }, signal);
        const scale = Number(r.scale);
        this.shots.set(id, scale);
        return { png: String(r.png), width: Number(r.width), height: Number(r.height), scale };
    }

    /** Does one thing in the window. Places are in a screenshot's pixels. */
    async act(app: OpenApp, command: Reply & { x?: number; y?: number; toX?: number; toY?: number; ref?: string }, window: string | undefined, signal: AbortSignal): Promise<{ note?: string }> {
        this.claim(app);
        const last = this.seen.get(app.pid);
        // A new helper can't tell what the user has done there since.
        if (last && last.run !== helperRun()) throw new ComputerError(`It's been a while since you looked at ${app.name}, so nothing was done. Take a new snapshot first.`);
        // A ref from before this (a resumed session's) could be another element's now.
        if (command.ref && !(this.given.run === helperRun() && this.given.refs.has(command.ref))) throw new ComputerError(`${command.ref} isn't from an outline you have, so nothing was done. Take a snapshot first.`);
        // Never looked at, or another window than the last: a place or "the window" would be a guess.
        if (!last || (window && this.windowOf(app, window) !== last.window)) await this.look(app, { window, between: true, aim: true }, signal);
        const places = (["x", "y", "toX", "toY"] as const).filter((n) => typeof command[n] === "number");
        // What it's called decides how it's done (a password isn't said again): one that isn't known isn't used.
        if (command.ref && !this.nodeOf(app.pid, command.ref)) throw new ComputerError(`${command.ref} isn't there any more: nothing was done. Take a new snapshot.`);
        // Used by the user while another window was read: the model hasn't been told.
        if (this.touched.has(this.seen.get(app.pid)!.window)) throw new ComputerError(USED_SINCE);
        const k = this.shots.get(this.seen.get(app.pid)!.window);
        if (places.length && !k) throw new ComputerError("x and y are a screenshot's pixels, and you have none of this window yet, so nothing was done. Take a snapshot with screenshot first.");
        const at = Object.fromEntries(places.map((n) => [n, command[n]! / k!]));
        const r = await this.command(app, { ...command, ...at, cmd: "act" }, signal);
        this.claim(app);
        return typeof r.note === "string" ? { note: r.note } : {};
    }

    /** Whether a ref is a page's button for a menu the page draws itself. */
    opensOwn = (app: OpenApp, ref: string): boolean => Boolean(this.nodeOf(app.pid, ref)?.opens);
    private nodeOf(pid: number, ref: string): OutlineNode | undefined {
        const s = this.seen.get(pid), run = helperRun();
        return (s?.run === run ? s.nodes.get(ref) : undefined) ?? (this.parts.run === run ? this.parts.nodes.get(ref) : undefined);
    }

    /** Clicks a page's menu button, and the item in what opens: its own menu isn't one of the app's, so it's found in the window. */
    async actInDrawn(app: OpenApp, ref: string, path: string[], window: string | undefined, signal: AbortSignal): Promise<{ note?: string }> {
        // What's new is told from what that window had.
        const last = this.seen.get(app.pid);
        if (!last || (window && this.windowOf(app, window) !== last.window)) await this.look(app, { window, between: true, aim: true }, signal);
        const seen = this.seen.get(app.pid);
        let from = seen?.nodes ?? new Map<string, OutlineNode>();
        // The window is the one just read: its title can have changed since.
        await this.act(app, { action: "click", ref }, undefined, signal);
        const plain = (t: string | undefined) => (t ?? "").toLowerCase().replaceAll("…", "...").replace(/\s+/g, " ").trim();
        for (const name of path) {
            const until = Date.now() + 1500;
            let item: OutlineNode | undefined, news: OutlineNode[] = [];
            // Not shown to the model, so the user's own use of the window meanwhile still stops the next click.
            const { now } = await this.watch(app, { aim: true }, signal, (now) => {
                news = inMenus(now.look.nodes, from);
                const called = news.filter((n) => plain(n.label) === plain(name));
                // A list's heading can be called the same as something to click in it.
                item = called.find((n) => n.role !== "AXStaticText") ?? called[0];
                return Boolean(item) || Date.now() >= until;
            });
            // What was opened stays open, and the model is shown it.
            if (!item && seen) this.seen.set(app.pid, seen);
            if (!item) return { note: news.length ? `Nothing called ${JSON.stringify(name)} opened, so nothing was chosen: click what you want of what's new.` : "Nothing opened there, so nothing was chosen." };
            from = now.nodes;
            this.given.refs.add(item.ref);
            await this.act(app, { action: "click", ref: item.ref }, undefined, signal);
        }
        // Told against what the model saw, not what was read on the way.
        if (seen) this.seen.set(app.pid, seen);
        return {};
    }

    private async command(app: OpenApp, command: Reply, signal: AbortSignal): Promise<Reply> {
        const window = this.seen.get(app.pid)?.window;
        try {
            return await this.withAccess(signal, () => this.call({ ...command, pid: app.pid, ...(window ? { window } : {}) }, signal));
        } catch (e) {
            const why = (e as Error).message;
            if (why === "STALE") throw new ComputerError(`${String(command.ref)} isn't there any more: nothing was done. Take a new snapshot.`);
            if (why === "USER_BUSY") throw new ComputerError(`The user is typing or clicking in ${app.name}, so nothing was done: it would have got in their way. Wait a little and try again, or do it by an element's ref (a click or typing by ref mostly works beside them).`);
            if (why === "USER_USED") throw new ComputerError(USED_SINCE);
            if (why === "USER_STOPPED") throw new ComputerError(`The user started using this window, so it stopped partway. Take a new snapshot to see how far it got. If they keep using it, leave it to them and say so.`);
            if (why === "CAVVY_PAGE") throw new ComputerError(CAVVY_PAGE);
            if (why === "That window is gone.") throw new ComputerError(GONE);
            if (why === "NO_WINDOW") throw new ComputerError(`${app.name} has no window open. Open one with action open, or from its menus.`);
            if (why === "CANCELLED") throw new ComputerError("Interrupted by user.");
            throw e;
        }
    }

    /** What the model gets: the refs in it are the ones it can use. */
    gave(text: string) {
        if (this.given.run !== helperRun()) this.given = { run: helperRun(), refs: new Set() };
        for (const m of text.matchAll(/\[(e\d+)\]/g)) this.given.refs.add(m[1]!);
        if (this.telling !== undefined && text.includes(USED)) this.touched.delete(this.telling);
        this.telling = undefined;
    }

    /** Where text the last read looked for is, when it's there but scrolled out of view. */
    private whereIs(app: OpenApp): string | undefined {
        const seen = this.seen.get(app.pid);
        if (!seen?.found) return undefined;
        const { in: ref, side } = seen.found, box = seen.nodes.get(ref);
        return redact(`scrolled out of view, further ${side}${box ? ` in ${nodeName(box)} [${ref}]` : ""}`);
    }

    /** What a ref was called in the last outline, for the approval card and the result. */
    nameOf(pid: number | undefined, ref: string): string | undefined {
        for (const p of pid === undefined ? this.seen.keys() : [pid]) {
            const n = this.nodeOf(p, ref);
            if (n) return redact(nodeName(n));
        }
        return undefined;
    }

    private free() {
        for (const [pid, u] of users) if (u.by.delete(this) && !u.by.size) users.delete(pid);
    }

    /** Its turn is over: the apps it worked in are free for other sessions, and no longer shown as used. What it knows of them stays. */
    letGo() {
        this.showed = undefined;
        this.free();
        if (this.used) tellHelper({ cmd: "rest", session: this.id });
    }

    dispose() {
        this.free();
        if (this.used) tellHelper({ cmd: "release", session: this.id });
        this.used = false;
        this.seen.clear();
    }
}

/** Asks for a permission the way the settings page does, and waits until macOS has it (`waitMs`), or not. */
export async function waitForAccess(what: keyof ComputerAccess, signal: AbortSignal, waitMs = 180_000): Promise<boolean> {
    await askForAccess(what);
    for (const until = Date.now() + waitMs; Date.now() < until && !signal.aborted; ) {
        await Bun.sleep(1500);
        if ((await computerAccess())[what]) return true;
    }
    return false;
}
