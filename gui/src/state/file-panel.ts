// Loaded with the file tools (the diff reader's chunk, fetched once the window is idle). The Files tab's selection,
// open folders and unfinished edits, per project: kept across tab switches, and across a window reload (going to
// another machine). Quitting asks first while edits are unsaved.
import { batch, createSignal } from "solid-js";
import type { Methods } from "@shared/protocol";
import { app, awayMachine, editorReaches, handleFor, reportError, rpc, rpcFor, toast } from "./app";
import { openInEditor } from "./actions";
import { setAgentFocus, setInspectorPane, setReview, setSettingsTab } from "./ui";
import { split } from "./split";
import { setPrefs } from "./prefs";
import { electron, machine } from "../lib/platform";
import { RpcError, type Rpc } from "../lib/rpc";

/**
 * A project by the machine it's on and its folder: the same key from whichever machine the window is on, so edits
 * that come over the window's move to another machine are found there. `away`: the other machine it's seen on from
 * this window (state/app.ts awayMachine: "" this computer, from a window on a server), `own` the window's machine.
 */
export const keyOf = (away: string | undefined, own: string | undefined, cwd: string) => JSON.stringify([away ?? own ?? "", cwd]);
export const projectKey = (cwd: string, id?: string) => keyOf(awayMachine(id), machine, cwd);

/**
 * Before a session, a project's files are read, saved and opened only on a connection that has inspected it for Home
 * (src/server/engine.ts homeProject). One that came back after a drop hasn't: it's told again, and asked once more.
 */
export async function inProject<T>(link: Pick<Rpc, "call">, cwd: string, id: string | undefined, ask: () => Promise<T>, current = () => true): Promise<T> {
    try {
        return await ask();
    } catch (e) {
        if (id !== undefined || !(e instanceof RpcError) || e.code !== "not_open" || !current()) throw e;
        await link.call("projects.inspect", { path: cwd, home: true });
        if (!current()) throw e;
        return ask();
    }
}

/**
 * What a read that failed leaves in the Files tab. With no answer about the file (the connection was down, or the
 * session isn't open over it yet) nothing is known: `held`, the last read of the same thing, stays on screen. Any
 * other failure is the answer.
 */
export function afterFailure<T>(held: T | undefined, e: unknown, failed: (message: string) => T): T {
    if (held !== undefined && e instanceof RpcError && (e.code === "disconnected" || e.code === "not_open")) return held;
    return failed(e instanceof Error ? e.message : String(e));
}

/** A folder listed again: the list held when it names the same entries, so no row is drawn again. */
export function sameList(held: string[] | undefined, paths: string[]): boolean {
    return held !== undefined && held.length === paths.length && held.every((path, i) => path === paths[i]);
}

/** `path`, as a tool or a reply names it, from the project's folder. Undefined: not a file inside it (`~/` is the home folder, as the tools read it). */
export function pathInProject(cwd: string, path: string): string | undefined {
    if (/^~(\/|$)/.test(path)) return undefined;
    const parts: string[] = [];
    for (const s of (path.startsWith("/") ? path : `${cwd}/${path}`).split("/")) {
        if (s === "..") parts.pop();
        else if (s && s !== ".") parts.push(s);
    }
    const full = `/${parts.join("/")}`;
    const root = cwd.endsWith("/") ? cwd : `${cwd}/`;
    return full.startsWith(root) ? full.slice(root.length) || undefined : undefined;
}

export type OpenOptions = { col?: number; folder?: boolean; sessionId?: string; cwd?: string; gitToken?: string; editor?: string; via?: (params: Methods["fs.open"]["params"]) => Promise<unknown> };
/**
 * Open a file at a line (or, with `folder`, a project) in the editor chosen in
 * Settings. The server resolves `path` against the session's folder and opens
 * only what's inside its folders.
 */
/** `gitToken`: a file a Git listing showed redacted (GitFileDiff.pathToken): the server opens it, `path` unused. `editor`: "finder" reveals it. */
/** `cwd`: a folder open in Cavvy (a terminal's) the path is in, instead of a session's. `via`: who asks, when not the window's own connection. */
export async function openFile(path: string, line: number | undefined, o: OpenOptions) {
    const sessionId = o.sessionId;
    if (!sessionId && !o.cwd) return;
    // No editor here opens a server's file: the Files tab shows it.
    if (sessionId && !editorReaches(sessionId) && !o.folder && !o.editor && o.gitToken === undefined) {
        const cwd = handleFor(sessionId)?.view.state.cwd;
        const inside = cwd && pathInProject(cwd, path);
        if (!inside) return void toast("Only this project's files open here", "warn");
        openPanelFile(projectKey(cwd, sessionId), { path: inside, line });
        return true;
    }
    try {
        await (o.via ?? ((params) => rpc.call("fs.open", params)))({ ...(o.cwd ? { cwd: o.cwd } : { sessionId }), ...(o.gitToken !== undefined ? { gitToken: o.gitToken } : { path }), line, col: o.col, folder: o.folder, ...(o.editor ? { editor: o.editor } : {}) });
        return true;
    } catch (e) {
        const code = e instanceof RpcError ? e.code : undefined;
        if (code === "no_editor" || code === "not_installed")
            return toast(code === "no_editor" ? "No editor chosen" : (e as Error).message, "warn", {
                label: "Settings",
                run: () => {
                    setSettingsTab("general");
                },
            });
        reportError(e);
    }
}

/** In your editor: a session's file through the session, a project's before one through Home's connection. */
export function openOutside(cwd: string, id: string | undefined, path: string, line?: number) {
    if (id !== undefined) return openInEditor(path, line, { sessionId: id });
    const link = rpcFor(undefined);
    return openInEditor(path, line, { cwd, via: (params) => inProject(link, cwd, undefined, () => link.call("fs.open", params)) });
}
type Target = { path: string; line?: number };
/** `original`: the file as editing began. Not known for an edit that came over a reload, which counts as unsaved. */
export type Draft = { version: string; original?: string; text: string; saving?: boolean; error?: string };
export const unsaved = (d: Draft) => d.text !== d.original;

function makeState() {
    const [target, select] = createSignal<Target>();
    const [drafts, setDrafts] = createSignal(new Map<string, Draft>());
    const [expanded, setExpanded] = createSignal(new Set<string>());
    const update = (path: string, draft?: Draft) => {
        setDrafts((prev) => {
            const next = new Map(prev);
            if (draft) next.set(path, draft);
            else next.delete(path);
            return next;
        });
        tell();
    };
    return { target, select, drafts, update, expanded, setExpanded };
}

const projects = new Map<string, ReturnType<typeof makeState>>();
export function filePanel(key: string) {
    if (!projects.has(key)) projects.set(key, makeState());
    return projects.get(key)!;
}

export function openPanelFile(key: string, target: Target) {
    batch(() => {
        filePanel(key).select(target);
        // The side panel isn't shown beside a sub-agent's view (App.tsx panelShown): the file opens beside its session.
        if (!split()) setAgentFocus(undefined);
        setReview(undefined);
        setInspectorPane("files");
        setPrefs("panel", true);
    });
}

/** Files with unsaved edits, in every project this window has edited. */
export function unsavedCount() {
    let n = 0;
    for (const p of projects.values()) for (const d of p.drafts().values()) if (unsaved(d)) n++;
    return n;
}

// The desktop app asks before it quits while this isn't 0 (desktop-electron/src/main.ts).
let told = 0;
function tell() {
    const n = unsavedCount();
    if (n !== told) electron?.fileEdits?.((told = n));
}

/** Where a reload finds them. */
export const CARRIED = "cavvy.fileEdits";
type Carried = [key: string, target: Target | undefined, drafts: [path: string, version: string, text: string][]][];

/** Written as the page goes. Storage has a limit: past it the largest edits are left out, so the others still come. */
export function carry(store: Pick<Storage, "setItem" | "removeItem">) {
    const kept: Carried = [];
    for (const [key, p] of projects) {
        const drafts = [...p.drafts()].filter(([, d]) => unsaved(d)).map(([path, d]): Carried[number][2][number] => [path, d.version, d.text]);
        if (p.target() || drafts.length) kept.push([key, p.target(), drafts]);
    }
    for (;;) {
        try {
            store.removeItem(CARRIED);
            if (kept.length) store.setItem(CARRIED, JSON.stringify(kept));
            return;
        } catch {
            const largest = kept.flatMap((k) => k[2]).sort((a, b) => b[2].length - a[2].length)[0];
            if (!largest) return;
            for (const k of kept) k[2] = k[2].filter((d) => d !== largest);
        }
    }
}

export function restore(store: Pick<Storage, "getItem" | "removeItem">) {
    try {
        const kept = store.getItem(CARRIED);
        store.removeItem(CARRIED);
        for (const [key, target, drafts] of (kept ? JSON.parse(kept) : []) as Carried) {
            const p = filePanel(key);
            if (target) p.select(target);
            for (const [path, version, text] of drafts) p.update(path, { version, text });
        }
    } catch {
        // Nothing readable was carried.
    }
}

if (typeof window !== "undefined") {
    restore(sessionStorage);
    // Said once however many there are: the app kept the last page's count while this one loaded.
    electron?.fileEdits?.((told = unsavedCount()));
    window.addEventListener("pagehide", () => carry(sessionStorage));
    window.addEventListener("beforeunload", (e) => {
        carry(sessionStorage);
        // In a browser tab, closing it has no quit question: the browser asks.
        if (!electron && unsavedCount()) e.preventDefault();
    });
}
