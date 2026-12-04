// What the rewind dialog (gui/src/components/RewindDialog.tsx) says of each prompt and its plan, drawn by the real
// component with Solid's renderer: only the server and the app around it are stood in for.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as solid from "../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text } from "./helpers/gui-slots";
import { libImports } from "./helpers/gui-imports";

const file = new URL("../gui/src/components/RewindDialog.tsx", import.meta.url);
const source = readFileSync(file, "utf8").replace(/^import [\s\S]*?;\n/gm, "");
const libs = await libImports(file, ["../lib/platform", "../lib/clock"]);

/** The prompts the session can rewind to, and each one's plan, by its index. */
const TARGETS = [
    { index: 0, text: "forked", forked: true, tracked: true, files: 2 },
    { index: 1, text: "cli untracked", tracked: true, files: 0, backends: ["Claude Code", "Codex"] },
    { index: 2, text: "not tracked", tracked: false, files: 0 },
    { index: 3, text: "not tracked cli", tracked: false, files: 0, backends: ["Codex"] },
    { index: 4, text: "files and cli", tracked: true, files: 2, backends: ["Codex"] },
    { index: 5, text: "one file", tracked: true, files: 1 },
    { index: 6, text: "whole folder", tracked: true, files: 0, backends: ["Codex"], whole: true },
    { index: 7, text: "nothing", tracked: true, files: 0 },
];
const file1 = { path: "src/a.ts", action: "restore" };
const PLANS: Record<number, object> = {
    0: { restore: [], tracked: true, whole: false, forked: true },
    1: { restore: [file1], tracked: true, whole: false, refused: "Another session is working here.", backends: ["Claude Code", "Codex"] },
    2: { restore: [], tracked: true, whole: false, refused: "Couldn't read the files as they are now." },
    3: { restore: [], tracked: true, whole: false, backends: ["Codex"] },
    4: { restore: [], tracked: true, whole: true },
    5: { restore: [], tracked: false, whole: false },
    6: { restore: [file1, { path: "b.ts", action: "delete" }], more: 3, tracked: true, whole: true },
    7: { restore: [file1], tracked: true, whole: false, forked: true },
    8: { restore: [file1], tracked: true, whole: false, backends: ["Codex"] },
};
const TARGETS_PLUS = [...TARGETS, { index: 8, text: "one file again", tracked: true, files: 1 }];

function mount() {
    const [open, setOpen] = solid.createSignal(false);
    let target: number | undefined;
    const Dialog = (p: { open: boolean; title: string; children: unknown }) => {
        const n = node("dialog");
        renderer.insert(n, () => (p.open ? p.children : undefined));
        return n;
    };
    const stub = () => node("icon");
    const RewindDialog = component(source, "RewindDialog", {
        ...libs,
        app: { activeId: "s" }, connFor: () => "open", handleFor: () => ({ view: { state: { busy: false } } }), reportError(e: unknown) { throw e; }, toast() {},
        rpc: { call: async (method: string, p: { index?: number }) => method === "session.rewindTargets" ? TARGETS_PLUS : method === "session.rewindPlan" ? { index: p.index, planId: "p", skipped: [], ...PLANS[p.index!] } : method === "session.rewindCanUndo" ? false : null },
        rewindOpen: open, setRewindOpen: setOpen, rewindTarget: { get: () => target, set: (v: number | undefined) => void (target = v) },
        refreshGitChanges() {}, undoRestore() {}, userMovedFocus: () => true, Dialog, AlertTriangle: stub,
    });
    const root = node("root");
    let dispose!: () => void;
    solid.createRoot((d: () => void) => { dispose = d; renderer.insert(root, () => RewindDialog()); });
    return { root, dispose, open: (at?: number) => { setOpen(false); target = at; setOpen(true); } };
}
const settle = async () => { for (let i = 0; i < 8; i++) await Bun.sleep(0); };
const cls = (root: Node, c: string) => all(root).filter((n) => String(n.props.class ?? "").split(/\s+/).includes(c)).map(text);
const g = globalThis as { requestAnimationFrame?: unknown };
const hadFrame = "requestAnimationFrame" in g;
const frame = g.requestAnimationFrame;
beforeAll(() => void (g.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0)));
afterAll(() => {
    if (hadFrame) g.requestAnimationFrame = frame;
    else delete g.requestAnimationFrame;
});

test("pinned: what each prompt's row says changed", async () => {
    const d = mount();
    try {
        d.open();
        await settle();
        expect(all(d.root).filter((n) => n.tag === "button" && n.props.role === "radio").map((n) => cls(n, "rw-changed").join(" | "))).toEqual([
            "from before the fork", "Claude Code and Codex changes not tracked", "files not tracked", "Codex changes not tracked", "2 files changed · Codex changes not tracked", "1 file changed", "", "", "1 file changed",
        ]);
    } finally { d.dispose(); }
});

test("pinned: a plan's lines: why only Cavvy's edits can be restored, the files' heading, and when there are none", async () => {
    const d = mount();
    try {
        const said: Record<number, object> = {};
        for (const at of Object.keys(PLANS).map(Number)) {
            d.open(at);
            await settle();
            const plan = all(d.root).find((n) => n.props.class === "rw-plan");
            said[at] = { notes: plan ? cls(plan, "note-body") : [], head: cls(d.root, "rw-head"), none: cls(d.root, "rw-none"), foot: cls(d.root, "rw-foot") };
        }
        expect(said).toEqual({
            0: { notes: ["Files changed before the fork can only be restored in the original session."], head: [], none: ["No file changes to undo since the fork."], foot: ["Changes made by shell commands aren't undone."] },
            1: { notes: ["Another session is working here: only Cavvy's edits can be restored. Use git for Claude Code's and Codex's."], head: ["Cavvy changed 1 file since then:"], none: [], foot: [] },
            2: { notes: ["Couldn't read the files as they are now, so files can't be restored. Use git."], head: [], none: [], foot: [] },
            3: { notes: ["What Codex changed in files isn't undone. Use git for that."], head: [], none: ["Cavvy made no file changes to undo since then."], foot: ["Changes made by shell commands aren't undone."] },
            4: { notes: [], head: [], none: ["No file changes to undo since then."], foot: [] },
            5: { notes: [], head: [], none: ["File changes from then can't be undone."], foot: ["Changes made by shell commands aren't undone."] },
            6: { notes: [], head: ["5 files changed since then:"], none: [], foot: ["and 3 more"] },
            7: { notes: ["Files changed before the fork can only be restored in the original session."], head: ["Cavvy changed 1 file in this session since the fork:"], none: [], foot: ["Changes made by shell commands aren't undone."] },
            // The row already says 1 file changed: no heading.
            8: { notes: ["What Codex changed in files isn't undone, except in the files below. Use git for that."], head: [], none: [], foot: ["Changes made by shell commands aren't undone."] },
        });
    } finally { d.dispose(); }
});
