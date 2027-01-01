import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";
import type { PageRow } from "../mobile/core/src/page";

let machine: Awaited<ReturnType<typeof startMachine>>;
let phone: ReturnType<typeof startPhone>;
let handle: typeof machine.engine.handle;
beforeAll(async () => {
    machine = await startMachine();
    handle = machine.engine.handle;
}, 60_000);
afterEach(() => {
    phone?.end();
    machine.engine.handle = handle;
});
afterAll(() => machine?.stop());

const page = () => phone.views.get("form");
const rows = (): PageRow[] => page()?.sections.flatMap((s: any) => s.rows) ?? [];
const button = (label: string): PageRow => page().buttons.find((r: PageRow) => r.label === label);
const press = (row: PageRow) => phone.run(...row.do!);
const pick = (i: number) => press(rows().find((r) => r.id === String(i))!);
const open = async () => {
    phone.tell("open", "form", "page:rewind", JSON.stringify({ id: machine.session }));
    await until(() => rows().some((r) => r.id === "0"));
};
const box = () => phone.views.get("box");
const toasts = () => phone.views.get("toasts").map((t: any) => t.text);

async function show(id: string) {
    phone = startPhone(machine);
    await until(() => phone.views.get("list")?.rows?.length);
    phone.tell("open", "toasts", "toasts", "{}");
    phone.tell("open", "session", "session", JSON.stringify({ id }));
    await phone.run("activate", { id });
    await until(() => phone.views.get("session")?.turns?.length && !phone.views.get("session").busy);
    phone.tell("open", "box", "box", JSON.stringify({ id }));
}

async function start() {
    const holds = new Map<string, Promise<void>>();
    const calls: { name: string; p: any }[] = [];
    let serial = 0;
    let fail = false;
    let empty = false;
    let partial = false;
    machine.engine.handle = async (client, name, p) => {
        if (!name.startsWith("session.rewind")) return handle.call(machine.engine, client, name, p);
        calls.push({ name, p });
        await holds.get(name);
        if (name === "session.rewindCanUndo") return empty as never;
        if (name === "session.rewindUndo") return { restored: ["other"], failed: [] } as never;
        if (name === "session.rewindTargets") return empty ? [] as never : [
            { index: 0, text: "first", tracked: true, files: 1, backends: ["Codex"] },
            { index: 1, text: "second", tracked: false, files: 0, forked: true },
        ] as never;
        if (name === "session.rewindPlan") {
            const { index } = p as { index: number };
            return {
                index, planId: "plan-" + ++serial, restore: [{ path: index ? "later" : "first-file", outside: !index, action: "write" }], skipped: [],
                tracked: true, refused: "Another session is working here.", backends: ["Codex"],
            } as never;
        }
        if (name === "session.rewind") {
            if (partial) return { failed: [{ path: "first-file", error: "Locked" }], restored: ["other"], text: "first", undo: "some" } as never;
            if (fail) return { failed: [{ path: "first-file", error: "Locked" }], restored: [], text: "first" } as never;
            return { failed: [], restored: ["first-file"], text: "first", images: [{ mediaType: "image/png", data: "AQ==" }], files: [{ name: "readme.txt", data: "YWJj" }], undo: "u" } as never;
        }
        return false as never;
    };
    await show(machine.session);
    await open();
    return {
        fail: () => { fail = true; },
        partial: () => { partial = true; },
        empty: () => { empty = true; },
        calls: (name = "session.rewind") => calls.filter((c) => c.name === name).map((c) => c.p),
        hold(name: string) {
            const wait = Promise.withResolvers<void>();
            holds.set(name, wait.promise);
            return () => { holds.delete(name); wait.resolve(); };
        },
    };
}

test("the confirmation is only good for the plan shown to the user", async () => {
    const server = await start();
    await pick(0);
    await until(() => !button("Restore both").off);
    const first = button("Restore both");
    expect(first.sure?.yes).toBe("Restore anyway");
    expect(button("Conversation only").sure).toBeUndefined();
    await pick(1);
    await until(() => rows().some((r) => r.id === "later"));
    await press(first);
    expect(server.calls()).toEqual([]);
    await press(button("Code only"));
    expect(server.calls()).toEqual([{ id: machine.session, index: 1, planId: "plan-2", code: true, conversation: false }]);
    expect(box().text).toBe("");
});

test("late replies cannot change another prompt, close a new sheet or apply a choice twice", async () => {
    const server = await start();
    const answer = server.hold("session.rewindPlan");
    await pick(1);
    await until(() => server.calls("session.rewindPlan").length);
    await pick(0);
    await until(() => server.calls("session.rewindPlan").length === 2);
    answer();
    await until(() => rows().some((r) => r.id === "first-file"));
    const done = server.hold("session.rewind");
    const both = button("Restore both");
    const result = press(both);
    await until(() => server.calls().length);
    await press(both);
    expect(server.calls()).toHaveLength(1);
    phone.tell("close", "form");
    await open();
    done();
    expect(await result).toBeFalsy();
    await until(() => box().text === "first");
    expect(box().attachments).toHaveLength(2);
    expect(toasts()).toContain("Restored 1 file and the conversation");
    expect(button("Restore both").off).toBe(true);
    await expect(press(both)).rejects.toThrow("no action");
});

test("untracked files carry the same warning as in the window and a failed restore does not return the prompt", async () => {
    const server = await start();
    expect(rows()[0]!.detail).toBe("1 file changed · Codex changes not tracked");
    expect(rows()[1]!.detail).toBe("from before the fork");
    await pick(0);
    await until(() => !button("Restore both").off);
    expect(rows().find((r) => r.id === "refused")?.label).toContain("Use git for Codex's");
    server.fail();
    await press(button("Restore both"));
    expect(toasts()).toContain("Couldn't restore first-file: Locked");
    expect(toasts()).not.toContain("Rewound the conversation");
    expect(box().text).toBe("");
});


test("a partial restore offers Undo for exactly those files and leaves the draft alone", async () => {
    const server = await start();
    await pick(0);
    await until(() => !button("Restore both").off);
    server.partial();
    await press(button("Restore both"));
    await until(() => toasts().includes("Restored 1 file"));
    expect(toasts()).toContain("Couldn't restore first-file: Locked");
    expect(box().text).toBe("");
    const toast = phone.views.get("toasts").find((t: any) => t.text === "Restored 1 file");
    await phone.run("toast.do", { id: toast.id });
    await until(() => toasts().includes("Put back 1 file"));
    expect(server.calls("session.rewindUndo")).toEqual([{ id: machine.session, undo: "some" }]);
});

test("Undo last restore remains available with no prompts left", async () => {
    const server = await start();
    phone.tell("close", "form");
    server.empty();
    phone.tell("open", "form", "page:rewind", JSON.stringify({ id: machine.session }));
    await until(() => rows().some((r) => r.id === "undo"));
    expect(rows().some((r) => r.id === "0")).toBe(false);
    await press(rows().find((r) => r.id === "undo")!);
    await until(() => toasts().includes("Put back 1 file"));
    expect(server.calls("session.rewindUndo")).toEqual([{ id: machine.session }]);
});

test("a sheet opened directly for an inactive session never offers the previous plan", async () => {
    const server = await start();
    phone.tell("close", "form");
    phone.tell("open", "form", "page:rewind", JSON.stringify({ id: "not-active" }));
    expect(page().error).toBe("This session is no longer open.");
    expect(server.calls("session.rewindTargets")).toHaveLength(1);
});

test("rewinding the real conversation returns the prompt above unsent text without sending it", async () => {
    const id = (await machine.handle("session.create", { cwd: machine.cwd })).state.id;
    await machine.handle("session.send", { id, text: "The original prompt" });
    await show(id);
    await phone.run("typed", { id, text: "Still typing" });
    await until(() => box().text === "Still typing");
    phone.tell("open", "form", "page:rewind", JSON.stringify({ id }));
    await until(() => rows().some((r) => r.label === "The original prompt"));
    await press(rows().find((r) => r.label === "The original prompt")!);
    await until(() => !button("Conversation only").off);
    expect(button("Restore both").off).toBe(true);
    expect(button("Code only").off).toBe(true);
    expect(await press(button("Conversation only"))).toEqual({ close: 1 });
    await until(() => box().text === "The original prompt\nStill typing");
    expect(await machine.handle("session.rewindTargets", { id })).toEqual([]);
    expect(toasts()).toContain("Rewound the conversation");
});
