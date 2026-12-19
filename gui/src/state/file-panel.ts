// Loaded with the file tools (the diff reader's chunk, fetched once the window is idle). The Files tab's selection,
// open folders and unfinished edits, per project: kept across tab switches, and across a window reload (going to
// another machine). Quitting asks first while edits are unsaved.
import { batch, createSignal } from "solid-js";
import { awayMachine } from "./app";
import { setInspectorPane, setReview } from "./ui";
import { setPrefs } from "./prefs";
import { electron } from "../lib/platform";

export const projectKey = (cwd: string, id?: string) => JSON.stringify([awayMachine(id), cwd]);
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
    window.addEventListener("pagehide", () => carry(sessionStorage));
    window.addEventListener("beforeunload", (e) => {
        carry(sessionStorage);
        // In a browser tab, closing it has no quit question: the browser asks.
        if (!electron && unsavedCount()) e.preventDefault();
    });
}
