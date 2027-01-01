// Render the real Recently deleted dialog with Solid reactivity; the server, the dialog frame and navigation are adapters.
import { expect, test } from "bun:test";
import { agoText } from "../../gui/src/lib/format";
import { readFileSync } from "node:fs";
import * as solid from "../../gui/node_modules/solid-js/dist/solid.js";
import { all, component, node, renderer, text, type Node } from "../helpers/gui-render";

const source = ["state/deleted-sessions.ts", "components/RecentlyDeleted.tsx"]
    .map((name) => readFileSync(new URL(`../../gui/src/${name}`, import.meta.url), "utf8"))
    .join("\n")
    .replace(/^import [\s\S]*?;\n/gm, "")
    .replace(/^export /gm, "");
const has = (n: Node, cls: string) => !!n.props.class?.split(" ").includes(cls);
const byClass = (root: Node, cls: string) => all(root).filter((n) => has(n, cls));
const button = (root: Node, label: string) => all(root).find((n) => n.tag === "button" && text(n).trim() === label);
const settle = () => Bun.sleep(0);
// The dialog frame: its body only while open.
const Dialog = component(`function Dialog(p) { return <Show when={p.open}><div class="dialog">{p.children}</div></Show>; }`, "Dialog", {});

const TRASH = [
    { id: "b", title: "Add a dark theme", projectName: "acme", deletedAt: 2 },
    { id: "a", title: "Why does the login test fail", deletedAt: 1 },
];

/** `there`: what the servers list as deleted (asked apart from this machine's own); none unless given. */
function mount(answer: (method: string, params: any) => Promise<any>, there: () => Promise<any[]> = async () => [], listed?: { machine?: string }) {
    const [open, setOpen] = solid.createSignal(false);
    const calls = { rpc: [] as [string, any][], routes: [] as (string | undefined)[], opened: [] as string[], errors: [] as unknown[], from: [] as [string, string][] };
    const RecentlyDeleted = component(source, "RecentlyDeleted", {
        Dialog, machine: undefined,
        linkedMachine: () => undefined, rowOf: () => listed,
        Spinner: () => null,
        deletedOpen: open,
        setDeletedOpen: setOpen,
        agoText: (ms: number) => agoText(ms, ms === 1 ? ms : ms + 300_000),
        activate: async (id: string) => void calls.opened.push(id),
        reportError: (e: unknown) => void calls.errors.push(e),
        restoredFrom: (id: string, on: string) => void calls.from.push([id, on]),
        rpc: { call: (method: string, params: any, route?: string) => {
            if (method === "sessions.trash" && params?.servers) return there();
            calls.routes.push(route);
            calls.rpc.push([method, params]);
            return answer(method, params);
        } },
    });
    const root = node("root");
    const dispose = renderer.render(() => RecentlyDeleted(), root);
    return { root, dispose, open, setOpen, calls, rows: () => byClass(root, "row") };
}

test("opening it lists the trash, newest first, with where and when; nothing deleted says so", async () => {
    let list: any[] = TRASH;
    const d = mount(async () => list);
    try {
        expect(d.calls.rpc).toEqual([]);
        d.setOpen(true);
        expect(d.calls.rpc).toEqual([["sessions.trash", {}]]);
        await settle();
        expect(d.rows().map((r) => text(byClass(r, "row-title")[0]!))).toEqual(["Add a dark theme", "Why does the login test fail"]);
        expect(d.rows().map((r) => text(byClass(r, "row-sub")[0]!))).toEqual(["acme · Deleted 5m ago", "Deleted just now"]);
        expect(d.rows().map((r) => button(r, "Restore") !== undefined)).toEqual([true, true]);
        // Opened again, it asks again.
        list = [];
        d.setOpen(false);
        d.setOpen(true);
        await settle();
        expect(d.calls.rpc).toHaveLength(2);
        expect(d.rows()).toHaveLength(0);
        expect(text(byClass(d.root, "blank")[0]!)).toBe("Nothing deleted in the past week.");
    } finally {
        d.dispose();
    }
});

test("Restore puts it back and offers Open, which closes the dialog and opens it; a failed restore is reported and stays", async () => {
    let fail = false;
    let release!: () => void;
    const d = mount(async (method) => {
        if (method === "sessions.trash") return TRASH;
        await new Promise<void>((r) => (release = r));
        if (fail) throw new Error("Couldn't restore");
        return null;
    });
    try {
        d.setOpen(true);
        await settle();
        button(d.rows()[1]!, "Restore")!.props.onClick();
        expect(d.calls.rpc.at(-1)).toEqual(["session.restore", { id: "a" }]);
        expect(d.calls.routes.at(-1)).toBe("here");
        // One at a time: every Restore waits while one runs (the one restoring says "Restoring…").
        expect(d.rows().map((r) => byClass(r, "rd-btn")[0]!.props.disabled)).toEqual([true, true]);
        release();
        await settle();
        await settle();
        const back = d.rows()[1]!;
        expect(has(back, "back")).toBe(true);
        expect(text(byClass(back, "row-sub")[0]!)).toBe("Restored");
        expect(button(d.rows()[0]!, "Restore")!.props.disabled).toBe(false);
        button(back, "Open")!.props.onClick();
        expect(d.open()).toBe(false);
        expect(d.calls.opened).toEqual(["a"]);
        // Reopened: the restored one is no longer marked, and a failure leaves Restore in place.
        d.setOpen(true);
        await settle();
        fail = true;
        button(d.rows()[0]!, "Restore")!.props.onClick();
        release();
        await settle();
        await settle();
        expect(d.calls.errors.map((e) => (e as Error).message)).toEqual(["Couldn't restore"]);
        expect(has(d.rows()[0]!, "back")).toBe(false);
        expect(button(d.rows()[0]!, "Restore")!.props.disabled).toBe(false);
    } finally {
        d.dispose();
    }
});

test("what was deleted on a server is listed with this machine's, says where, and is restored and opened there", async () => {
    let servers!: (rows: any[]) => void;
    const d = mount(async (method) => (method === "sessions.trash" ? [] : null), () => new Promise((r) => (servers = r)));
    try {
        d.setOpen(true);
        await settle();
        // This machine has none, and the servers haven't said: not "Nothing deleted" yet.
        expect(byClass(d.root, "blank").map(text)).toEqual(["Loading…"]);
        servers([{ id: "b1", title: "On the server", projectName: "app", deletedAt: 5, machine: "box" }]);
        await settle();
        expect(d.rows().map((r) => text(byClass(r, "row-sub")[0]!))).toEqual(["box · app · Deleted 5m ago"]);
        button(d.rows()[0]!, "Restore")!.props.onClick();
        await settle();
        expect(d.calls.rpc.at(-1)).toEqual(["servers.relay", { name: "box", method: "session.restore", params: { id: "b1" } }]);
        button(d.rows()[0]!, "Open")!.props.onClick();
        expect([d.calls.from, d.calls.opened]).toEqual([[["b1", "box"]], ["b1"]]);
    } finally {
        d.dispose();
    }
});

test("a server that didn't say what's deleted there is named, not taken for none", async () => {
    const d = mount(async (method) => (method === "sessions.trash" ? [] : null), async () => ({ rows: [], silent: ["box"] }) as any);
    try {
        d.setOpen(true);
        await settle();
        expect(byClass(d.root, "blank").map(text)).toEqual(["Not shown: box."]);
    } finally {
        d.dispose();
    }
});

test("the local and server trash can each have the same id", async () => {
    const here = TRASH[0]!;
    const d = mount(async (method) => method === "sessions.trash" ? [here] : null,
        async () => [{ ...here, title: "On the server", deletedAt: 7, machine: "box" }]);
    try {
        d.setOpen(true);
        await settle();
        button(d.rows()[0]!, "Restore")!.props.onClick();
        await settle();
        expect(d.calls.rpc.at(-1)).toEqual(["servers.relay", { name: "box", method: "session.restore", params: { id: here.id } }]);
        expect(d.rows().map((row) => has(row, "back"))).toEqual([true, false]);
        expect(button(d.rows()[1]!, "Restore")).toBeDefined();
    } finally {
        d.dispose();
    }
});

test("reopening the list while restoring doesn't carry over busy or restored state", async () => {
    let finish!: () => void;
    let opened = 0;
    const d = mount(async (method) => {
        if (method === "sessions.trash") return [{ ...TRASH[0], deletedAt: ++opened }];
        return new Promise<void>((resolve) => finish = resolve);
    });
    try {
        d.setOpen(true);
        await settle();
        button(d.rows()[0]!, "Restore")!.props.onClick();
        d.setOpen(false);
        d.setOpen(true);
        await settle();
        const waiting = button(d.rows()[0]!, "Restore")?.props.disabled;
        finish();
        await settle();
        expect(has(d.rows()[0]!, "back")).toBe(false);
        expect(waiting).toBe(false);
    } finally {
        d.dispose();
    }
});

test("Open won't switch to a different copy that is already in the sidebar", async () => {
    const d = mount(async (method) => method === "sessions.trash" ? TRASH : null, undefined, { machine: "box" });
    try {
        d.setOpen(true);
        await settle();
        button(d.rows()[0]!, "Restore")!.props.onClick();
        await settle();
        button(d.rows()[0]!, "Open")!.props.onClick();
        expect(d.open()).toBe(true);
        expect(d.calls.opened).toEqual([]);
        expect((d.calls.errors[0] as Error).message).toContain("same ID");
    } finally {
        d.dispose();
    }
});

test("a failed list is not an empty trash", async () => {
    const d = mount(async () => { throw new Error("Can't list sessions"); });
    try {
        d.setOpen(true);
        await settle();
        expect(text(byClass(d.root, "blank")[0]!)).toBe("Can't list sessions");
    } finally {
        d.dispose();
    }
});
