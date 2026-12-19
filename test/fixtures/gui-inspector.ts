// The inspector's controls rendered with real Solid reactivity in an in-memory DOM (run by gui-inspector.test.ts):
// the diff reader's side-by-side toggle and the side panel's tab strip.
import { expect, test } from "bun:test";
import { readFileSync } from "fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text } from "../helpers/gui-render";
import { neighborTab, tabName } from "../../gui/src/lib/inspector";

const review = readFileSync(new URL("../../gui/src/components/ReviewPane.tsx", import.meta.url), "utf8");
const panel = readFileSync(new URL("../../gui/src/components/RightPanel.tsx", import.meta.url), "utf8");
const between = (source: string, from: string, to: string) => source.slice(source.indexOf(from), source.indexOf(to));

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
    const use = component(between(panel, "function useFolderChanges(", "const TITLES:"), "useFolderChanges", {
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
        FileDiff: icon, Globe: icon, Folder: icon, SquareTerminal: icon, GalleryVerticalEnd: icon, shortcutHint: (id: string) => id,
    });
    const Tabs = component(between(panel, "const TITLES:", "const TasksPane =") + between(panel, "const [openTabs,", "export function ReviewTabs"), "PanelTabs", {
        inspectorPane: pane, setInspectorPane: select, simulatorOffered: available, browserUnseen: () => false, simulatorUnseen: () => false,
        setReview() {}, setPrefs() {}, panelFull: () => false, setPanelFull() {}, collapsePanel: () => { hidden = true; }, withShortcut: (s: string) => s,
        Menu: (p: any) => () => p.open && p.children, PanelPicker, BrowserPane: icon, FilesPane: () => node("files"), PanelRight: icon, PanelActions: icon,
        FileDiff: icon, GalleryVerticalEnd: icon, Folder: icon, SquareTerminal: icon, MessageSquareText: icon, Globe: icon, Smartphone: icon, Plus: icon, Check: icon, X: icon, Maximize2: icon,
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
        expect(choices.children.map((row) => text(row).trim())).toEqual(["Changes app:toggleReview", "Browser", "Files", "Background tasks", "Terminal app:toggleTerminal"]);
        choices.children[2]!.props.onClick();
        expect(pane()).toBe("files");
        expect(all(root).some((n) => n.tag === "files")).toBe(true);
        expect(names("tab")).toEqual(["Files"]);
        click("Add tab");
        click("Browser");
        click("Close Files tab");
        expect(names("tab")).toEqual(["Browser"]);
        click("Add tab");
        click("Background tasks, 1 running");
        expect(names("tab")).toEqual(["Browser", "Background tasks, 1 running"]);
        click("Add tab");
        expect(names("menuitem")).not.toContain("Simulator");
        offer(true);
        expect(names("menuitem")).toContain("Simulator");
        click("Terminal");
        click("Close Browser tab");
        select("browser");
        select("terminal");
        expect(names("tab")).toEqual(["Background tasks, 1 running", "Terminal", "Browser"]);
        click("Close Terminal tab");
        expect(pane()).toBe("browser");
        click("Close Browser tab");
        expect(pane()).toBe("tasks");
        expect(hidden).toBe(false);
        click("Collapse side panel");
        expect(hidden).toBe(true);
        expect(names("tab")).toEqual(["Background tasks, 1 running"]);
        hidden = false;
        click("Close Background tasks tab");
        expect(hidden).toBe(true);
    } finally {
        dispose();
    }
});
