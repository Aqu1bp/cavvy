// The rewind dialog (gui/src/components/RewindDialog.tsx) compiled with Solid's client reactivity, as
// gui-confirm-dialog.test.ts does: only the renderer and the server are replaced. What it asks the server for, and when.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text } from "../helpers/gui-render";

import * as options from "../../src/agent/rewind-options";

const source = ["state/rewind.ts", "components/RewindDialog.tsx"].map((file) =>
    readFileSync(new URL("../../gui/src/" + file, import.meta.url), "utf8").replace(/^import .*;\r?\n/gm, ""),
).join("\n");

/** The dialog, the session shown (`show`), whether it's working (`work`), and what it asked the server. */
function rewind(restore?: (p: any) => Promise<unknown>) {
    const messages: { message: string; tone: string }[] = [];
    const drafts: unknown[] = [];
    const root = node("dialog");
    const [active, setActive] = solid.createSignal("a");
    const [open, setOpen] = solid.createSignal(false);
    const [busy, setBusy] = solid.createSignal<Record<string, boolean>>({});
    let target: number | undefined;
    const calls: { method: string; id: string; index?: number }[] = [];
    const errors: unknown[] = [];
    let title: unknown;
    const Icon = () => node("icon");
    const Dialog = (p: any) => solid.createMemo(() => {
        title = p.title;
        return p.open ? [p.children, p.footer] : [];
    });
    const RewindDialog = component(source, "RewindDialog", {
        app: { get activeId() { return active(); } },
        connFor: () => "open",
        handleFor: (id?: string) => (id ? { addDraft: (d: unknown) => drafts.push(d), view: { state: { get busy() { return Boolean(busy()[id]); } } } } : undefined),
        reportError: (e: unknown) => errors.push(e),
        rpc: {
            call: async (method: string, p: { id: string; index?: number }) => {
                calls.push({ method, id: p.id, ...(p.index !== undefined ? { index: p.index } : {}) });
                if (method === "session.rewindTargets") return busy()[p.id] ? [{ index: 0, text: "stale", files: 0, tracked: true }] : [{ index: 0, text: "first", files: 1, tracked: true }, { index: 1, text: "second", files: 0, tracked: true }];
                if (method === "session.rewind") return restore!(p);
                if (method === "session.rewindPlan") return { index: p.index, planId: "p", restore: restore ? [{ path: "f", action: "write", outside: true }] : [], skipped: [], tracked: true, whole: true, ...(busy()[p.id] ? { refused: "Couldn't read the files as they are now." } : {}) };
                return null;
            },
        },
        toast(message: string, tone: string) { messages.push({ message, tone }); },
        undoRestore() {},
        rewindOpen: open,
        setRewindOpen: setOpen,
        rewindTarget: { get: () => target, set: (v: number | undefined) => void (target = v) },
        plural: (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`,
        rewindTimes: (at: unknown[]) => at.map(() => undefined),
        refreshGitChanges() {},
        ...options,
        userMovedFocus: () => false,
        Dialog,
        AlertTriangle: Icon,
    });
    const dispose = renderer.render(RewindDialog, root);
    const asked = () => calls.filter((c) => c.method === "session.rewindTargets" || c.method === "session.rewindPlan");
    return {
        open: (at?: number) => { target = at; setOpen(true); },
        close: () => setOpen(false),
        show: setActive,
        work: (id: string, on: boolean) => setBusy({ ...busy(), [id]: on }),
        asked, errors, dispose, messages, drafts, isOpen: open,
        press(name: string) {
            const button = all(root).find((r) => r.tag === "button" && text(r).trim() === name);
            if (!button || button.props.disabled) throw new Error("Can't press " + name + " in " + text(root));
            button.props.onClick();
        },
        get title() { return title; },
    };
}

const settle = async () => { for (let i = 0; i < 6; i++) await Bun.sleep(0); };
const g = globalThis as { requestAnimationFrame?: unknown };
const hadFrame = "requestAnimationFrame" in g;
const frame = g.requestAnimationFrame;
beforeAll(() => void (g.requestAnimationFrame ??= (f: () => void) => setTimeout(f, 0)));
afterAll(() => {
    if (hadFrame) g.requestAnimationFrame = frame;
    else delete g.requestAnimationFrame;
});

test("opened for another session, it asks only for that one's prompts, never the last one's", async () => {
    const d = rewind();
    try {
        d.open(0);
        await settle();
        expect(d.asked()).toEqual([{ method: "session.rewindTargets", id: "a" }, { method: "session.rewindPlan", id: "a", index: 0 }]);
        d.close();
        // "a" deleted: another session is shown, and the dialog opened there.
        d.show("b");
        const before = d.asked().length;
        d.open();
        await settle();
        expect(d.asked().slice(before).every((c) => c.id === "b")).toBe(true);
        expect(d.asked().slice(before)).toEqual([{ method: "session.rewindTargets", id: "b" }]);
        expect(d.errors).toEqual([]);
    } finally {
        d.dispose();
    }
});

test("opened while a response runs: nothing is read until it ends, then the prompts and the plan are", async () => {
    const d = rewind();
    try {
        d.work("a", true);
        d.open(1);
        await settle();
        expect(d.asked()).toEqual([]);
        expect(d.title).toBe("Rewind");
        d.work("a", false);
        await settle();
        expect(d.asked()).toEqual([{ method: "session.rewindTargets", id: "a" }, { method: "session.rewindPlan", id: "a", index: 1 }]);
        expect(d.title).toBe("Rewind to before which prompt?");
        // Reopened on the same session, read again.
        d.close();
        d.open();
        await settle();
        expect(d.asked().filter((c) => c.method === "session.rewindTargets")).toHaveLength(2);
    } finally {
        d.dispose();
    }
});

test("only the explicit confirmation can overwrite an outside edit, and a failed restore reports no success", async () => {
    const sent: any[] = [];
    const d = rewind(async (p) => {
        sent.push(p);
        return { text: "first", restored: [], failed: [{ path: "f", error: "Locked" }] };
    });
    try {
        d.open(0);
        await settle();
        d.press("Code only");
        d.press("Restore both");
        expect(sent).toHaveLength(0);
        d.press("Restore anyway");
        await settle();
        expect(sent).toEqual([{ id: "a", index: 0, planId: "p", code: true, conversation: true }]);
        expect(d.messages).toEqual([{ message: "Couldn't restore f: Locked", tone: "error" }]);
        expect(d.drafts).toEqual([]);
    } finally {
        d.dispose();
    }
});

test("a reply after closing and reopening for the same session never dismisses the new dialog", async () => {
    const reply = Promise.withResolvers<unknown>();
    const d = rewind(() => reply.promise);
    try {
        d.open(0);
        await settle();
        d.press("Conversation only");
        d.close();
        d.open(1);
        await settle();
        reply.resolve({ text: "first", restored: [], failed: [] });
        await settle();
        expect(d.drafts).toMatchObject([{ text: "first" }]);
        expect(d.isOpen()).toBe(true);
    } finally {
        d.dispose();
    }
});
