// The inspector's controls rendered with real Solid reactivity in an in-memory DOM (run by gui-inspector.test.ts):
// the diff reader's resize handle and side-by-side toggle, and the side panel's Changes pane.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text } from "../helpers/gui-render";
import { neighborTab, tabName, REVIEW_DEFAULT, REVIEW_MIN, REVIEW_STEP, reviewDragWidth, reviewWidthRange } from "../../gui/src/lib/inspector";
import { frameDrag } from "../../gui/src/lib/drag";
import { fakeFrames } from "../helpers/frames";

const review = readFileSync(new URL("../../gui/src/components/ReviewPane.tsx", import.meta.url), "utf8");
const panel = readFileSync(new URL("../../gui/src/components/RightPanel.tsx", import.meta.url), "utf8");
const between = (source: string, from: string, to: string) => source.slice(source.indexOf(from), source.indexOf(to));

test("the reader's handle starts from the width shown, not the saved one, and takes arrow keys and a double-click", () => {
    const world = dragWorld();
    const frames = fakeFrames();
    const shown: (number | undefined)[] = [];
    const Resizer = component(between(review, "function ReviewResizer(", "export function ReviewPane("), "ReviewResizer", {
        // Saved at 420; the layout shows it at 640 (55% of the sheet).
        // A 1400px sheet: the conversation keeps 480, so it can widen to 920.
        shellLayout: () => ({ sheet: { w: 1400 }, inspector: { mode: "dock", width: 640 } }),
        setPrefs: (key: string, value: number) => saved.push([key, value]),
        setReviewDrag: (w: number | undefined) => shown.push(w),
        frameDrag: (o: Parameters<typeof frameDrag>[0]) => frameDrag({ ...o, frames }),
        reviewDragWidth, reviewWidthRange, REVIEW_DEFAULT, REVIEW_STEP,
        window: world.window, document: world.document,
    });
    const saved: [string, number][] = [];
    const root = node("root");
    const dispose = renderer.render(() => Resizer({}), root);
    try {
        const handle = all(root).find((n) => String(n.props.class).includes("rv-resizer"))!;
        expect(handle.props.role).toBe("separator");
        expect(handle.props["aria-valuenow"]).toBe(640);
        // Its range is the real one in pixels, not the 0-100 a separator defaults to.
        expect(handle.props["aria-valuemin"]).toBe(REVIEW_MIN);
        expect(handle.props["aria-valuemax"]).toBe(920);
        const listeners = world.listeners;
        const target = {};
        handle.props.onPointerDown({ button: 0, clientX: 500, pointerId: 1, preventDefault() {}, currentTarget: target });
        // Ten pixels left widens it from 640 on the next frame: no dead zone up to the width shown.
        listeners.pointermove!({ clientX: 490 });
        frames.run();
        expect(shown).toEqual([650]);
        // Moves within a frame show once, at the latest; nothing is saved until the release.
        listeners.pointermove!({ clientX: 520 });
        listeners.pointermove!({ clientX: 530 });
        frames.run();
        expect(shown).toEqual([650, 610]);
        expect(saved).toEqual([]);
        expect(world.classes.has("resizing")).toBe(true);
        // The release saves the last width at once, shown or not, and stops showing the dragged one.
        listeners.pointermove!({ clientX: 540 });
        listeners.pointerup!({});
        expect(saved).toEqual([["reviewWidth", 600]]);
        expect(shown).toEqual([650, 610, undefined]);
        expect(frames.pending()).toBe(0);
        expect(listeners.pointermove).toBeUndefined();
        expect(world.classes.has("resizing")).toBe(false);
        // Only the main button drags.
        const before = saved.length;
        handle.props.onPointerDown({ button: 2, clientX: 500, preventDefault() {}, currentTarget: target });
        expect(saved.length).toBe(before);
        const key = (k: string) => {
            let prevented = false;
            handle.props.onKeyDown({ key: k, preventDefault: () => (prevented = true) });
            return prevented;
        };
        expect(key("ArrowLeft")).toBe(true);
        expect(saved.at(-1)).toEqual(["reviewWidth", 640 + REVIEW_STEP]);
        expect(key("ArrowRight")).toBe(true);
        expect(saved.at(-1)).toEqual(["reviewWidth", 640 - REVIEW_STEP]);
        const n = saved.length;
        expect(key("Enter")).toBe(false);
        expect(saved.length).toBe(n);
        handle.props.onDblClick();
        expect(saved.at(-1)).toEqual(["reviewWidth", REVIEW_DEFAULT]);
    } finally {
        dispose();
    }
});

/** A stand-in for `window` and `document.body`: the listeners a drag adds, and the body's classes. */
function dragWorld() {
    const listeners: Record<string, ((e: any) => void) | undefined> = {};
    const classes = new Set<string>();
    return {
        listeners,
        classes,
        window: { addEventListener: (type: string, fn: any) => (listeners[type] = fn), removeEventListener: (type: string, fn: any) => listeners[type] === fn && delete listeners[type] },
        document: { body: { classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c) } } },
    };
}

test("closing the reader in the middle of a drag ends it: no resizing class or listeners left behind, and the width so far is kept", () => {
    const world = dragWorld();
    const frames = fakeFrames();
    const saved: [string, number][] = [];
    let shown: number | undefined;
    const Resizer = component(between(review, "function ReviewResizer(", "export function ReviewPane("), "ReviewResizer", {
        shellLayout: () => ({ sheet: { w: 1400 }, inspector: { mode: "dock", width: 640 } }),
        setPrefs: (key: string, value: number) => saved.push([key, value]),
        setReviewDrag: (w: number | undefined) => (shown = w),
        frameDrag: (o: Parameters<typeof frameDrag>[0]) => frameDrag({ ...o, frames }),
        reviewDragWidth, reviewWidthRange, REVIEW_DEFAULT, REVIEW_STEP,
        window: world.window, document: world.document,
    });
    const root = node("root");
    const dispose = renderer.render(() => Resizer({}), root);
    const handle = all(root).find((n) => String(n.props.class).includes("rv-resizer"))!;
    const el = { setPointerCapture() {}, addEventListener() {}, removeEventListener() {} };
    handle.props.onPointerDown({ button: 0, clientX: 500, pointerId: 1, preventDefault() {}, currentTarget: el });
    expect(world.classes.has("resizing")).toBe(true);
    world.listeners.pointermove!({ clientX: 480 });
    frames.run();
    expect(shown).toBe(660);
    // Esc closes the reader while the button is still down: the handle goes away.
    dispose();
    expect(world.classes.has("resizing")).toBe(false);
    expect(Object.keys(world.listeners).filter((k) => world.listeners[k])).toEqual([]);
    expect(saved).toEqual([["reviewWidth", 660]]);
    expect(shown).toBeUndefined();
    expect(frames.pending()).toBe(0);
});

test("the layout's two radios set the shared split signal, and say which is on", () => {
    const [reviewSplit, setReviewSplit] = solid.createSignal(false);
    const Toggle = component(between(review, "function SplitToggle(", "/** Lines that differ only in whitespace"), "SplitToggle", {
        reviewSplit, setReviewSplit,
        Columns2: () => node("icon"),
        Rows2: () => node("icon"),
    });
    const root = node("root");
    const dispose = renderer.render(() => Toggle(), root);
    try {
        const radio = (label: string) => all(root).find((n) => n.tag === "button" && n.props["aria-label"] === label)!;
        expect(radio("Unified").props["aria-checked"]).toBe(true);
        expect(radio("Side by side").props["aria-checked"]).toBe(false);
        radio("Side by side").props.onClick();
        expect(reviewSplit()).toBe(true);
        expect(radio("Side by side").props["aria-checked"]).toBe(true);
        expect(radio("Unified").props["aria-checked"]).toBe(false);
        radio("Unified").props.onClick();
        expect(reviewSplit()).toBe(false);
    } finally {
        dispose();
    }
});


/** useFolderChanges with git's answer and the server's replies under the test's control. */
function folderChanges(reply: () => Promise<unknown>) {
    const calls: string[] = [];
    const errors: unknown[] = [];
    const [git, setGit] = solid.createSignal<any>(undefined);
    const [busy, setBusy] = solid.createSignal(false);
    const use = component(between(panel, "function useFolderChanges(", "const openChanges ="), "useFolderChanges", {
        useGitChanges: () => [git],
        // The session's own folder: no other worktree it works in.
        whereWorks: () => undefined,
        sessionReadReady: () => true,
        reportError: (e: unknown) => errors.push(e),
        rpc: { call: (method: string) => (calls.push(method), reply()) },
    });
    const handle = { id: "s1", view: { state: { filesChanged: 0, get busy() { return busy(); } } } };
    let changes!: () => any;
    const dispose = solid.createRoot((d: () => void) => ((changes = use(() => handle)), d));
    return { calls, errors, setGit, setBusy, changes, dispose };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

test("outside a repository, Cavvy's record is asked for once per change, not again for each git reply", async () => {
    const f = folderChanges(async () => ({ files: [{ path: "notes.md", status: "added", added: 2, removed: 0, hunks: [] }], added: 2, removed: 0, tracked: true }));
    try {
        f.setGit({ repo: false, files: [], added: 0, removed: 0, bases: [], more: 0 });
        await settle();
        expect(f.calls).toEqual(["session.changes"]);
        expect(f.changes()).toMatchObject({ repo: false, count: 1, added: 2 });
        // Git answers again (its own refetch on the same change): the same "not a repository".
        f.setGit({ repo: false, files: [], added: 0, removed: 0, bases: [], more: 0 });
        await settle();
        expect(f.calls).toEqual(["session.changes"]);
        // A real change (a turn starts): one more.
        f.setBusy(true);
        await settle();
        f.setGit({ repo: false, files: [], added: 0, removed: 0, bases: [], more: 0 });
        await settle();
        expect(f.calls).toEqual(["session.changes", "session.changes"]);
    } finally {
        f.dispose();
    }
});
test("outside a repository, a failed request says so and leaves the reader reachable, rather than loading for ever", async () => {
    const f = folderChanges(async () => {
        throw new Error("session is gone");
    });
    try {
        f.setGit({ repo: false, files: [], added: 0, removed: 0, bases: [], more: 0 });
        await settle();
        expect(f.changes()).toMatchObject({ repo: false, count: 0, files: [], error: "session is gone" });
        expect(f.errors).toHaveLength(1);
    } finally {
        f.dispose();
    }
});

test("panel tabs follow external selections, reuse tools, and close to a neighbor or hide the panel", () => {
    const [pane, select] = solid.createSignal("picker");
    const [available, offer] = solid.createSignal(false);
    let hidden = false;
    const icon = () => node("svg");
    const picker = readFileSync(new URL("../../gui/src/components/PanelPicker.tsx", import.meta.url), "utf8");
    const PanelPicker = component(picker.slice(picker.indexOf("function PanelPicker(")), "PanelPicker", {
        FileDiff: icon, Globe: icon, Folder: icon, Terminal: icon, shortcutHint: (id: string) => id,
    });
    const Tabs = component(between(panel, "const TITLES:", "/** The Agents tab") + between(panel, "const [openTabs,", "export function ReviewTabs"), "PanelTabs", {
        inspectorPane: pane, setInspectorPane: select, simulatorOffered: available, browserUnseen: () => false, simulatorUnseen: () => false,
        setReview() {}, setPrefs() {}, panelFull: () => false, setPanelFull() {}, togglePanel: () => { hidden = true; },
        Menu: (p: any) => () => p.open && p.children, PanelPicker, PanelRight: icon, PanelActions: icon,
        FileDiff: icon, Bot: icon, SquareTerminal: icon, MessageSquareText: icon, Globe: icon, Smartphone: icon, Plus: icon, Check: icon, X: icon, Maximize2: icon,
        rowLive: () => true, neighborTab, tabName,
        onMount() {}, queueMicrotask() {},
    });
    const root = node("root");
    const dispose = renderer.render(() => Tabs({ handle: { id: "s1", view: { state: {} } }, work: { changes: () => undefined, agents: () => [], commands: () => [{}] } }), root);
    const names = (role: string) => all(root).filter((n) => n.props.role === role).map((n) => n.props["aria-label"]);
    const click = (name: string) => all(root).find((n) => n.props["aria-label"] === name)!.props.onClick();
    try {
        expect(names("tab")).toEqual([]);
        const choices = all(root).find((n) => n.props.class === "panel-choices insp-body")!;
        expect(choices.children.map((row) => text(row).trim())).toEqual(["Changes app:toggleReview", "Browser", "Files app:goToFile", "Terminal app:toggleTerminal"]);
        choices.children[1]!.props.onClick();
        expect(names("tab")).toEqual(["Browser"]);
        click("Add tab");
        click("Agents");
        expect(names("tab")).toEqual(["Browser", "Agents"]);
        click("Add tab");
        expect(names("menuitem")).not.toContain("Simulator");
        offer(true);
        expect(names("menuitem")).toContain("Simulator");
        click("Commands, 1 running");
        click("Close Browser tab");
        select("browser");
        select("commands");
        expect(names("tab")).toEqual(["Agents", "Commands, 1 running", "Browser"]);
        click("Close Commands tab");
        expect(pane()).toBe("browser");
        click("Close Browser tab");
        expect(pane()).toBe("agents");
        expect(hidden).toBe(false);
        click("Close Agents tab");
        expect(hidden).toBe(true);
    } finally {
        dispose();
    }
});
