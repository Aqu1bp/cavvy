import { expect, test } from "bun:test";
import { startMachine, startPhone, until } from "./helpers/phone-core";

async function fixture() {
    const m = await startMachine(undefined, { keepOpen: true });
    const id = m.session;
    const p = startPhone(m);
    await until(() => p.views.get("list")?.rows?.length);
    p.tell("open", "toasts", "toasts", "{}");
    for (const v of ["session", "box", "aside"]) p.tell("open", v, v, JSON.stringify({ id }));
    await p.run("activate", { id });
    await until(() => p.views.get("session")?.turns?.length);
    const aside = () => p.views.get("aside");
    const attachments = () => p.views.get("box").attachments;
    const again = () => p.views.get("toasts").find((t: any) => t.text === "Side chat closed");
    const end = async () => { p.end(); await m.stop(); };
    return { m, id, p, aside, attachments, again, end };
}

test("one first question, a literal slash command and an answer back as an attachment", async () => {
    const { m, id, p, aside, attachments, again, end } = await fixture();
    const gate = Promise.withResolvers<void>();
    try {
        const handle = m.engine.handle;
        const sent: any[] = [];
        let opens = 0;
        m.engine.handle = async (c, method, params) => {
            if (method === "session.sideChat") { opens++; await gate.promise; }
            if (method === "session.send") sent.push(params);
            return handle.call(m.engine, c, method, params);
        };
        const text = "/help with this line";
        const first = p.run("aside.ask", { id, text }), repeat = p.run("aside.ask", { id, text });
        await until(() => opens);
        gate.resolve();
        expect(await first).toBeTrue();
        expect(await repeat).toBeFalse();
        const chat = await until(() => aside()?.id);
        await until(() => aside().answer);
        expect(opens).toBe(1);
        expect(sent).toMatchObject([{ id: chat, text, literal: true }]);
        expect(JSON.stringify(m.engine.runtimes.get(id)!.session.messages)).not.toContain(text);
        await p.run("aside.bring", { id, chat });
        expect(attachments()).toMatchObject([{ name: "Side chat answer", kind: "text" }]);
        await p.run("aside.close", { id, chat });
        const undo = await until(again);
        await until(() => !aside()?.id);
        await p.run("toast.do", { id: undo.id });
        await until(() => aside()?.id === chat && aside().answer);
        expect(sent).toHaveLength(1);
    } finally {
        gate.resolve();
        await end();
    }
}, 20_000);

test("pasting a large explanation of a PDF header saves text when sending from the phone", async () => {
    const { m, id, p, attachments, end } = await fixture();
    try {
        const text = "%PDF-1.7\n" + "a".repeat(512 * 1024);
        expect(await p.run("pasted", { id, text })).toBe(true);
        expect(attachments()).toMatchObject([{ name: "Pasted text.txt", kind: "file" }]);
        const box = p.views.get("box");
        expect(await p.run("submit", { id, text: "Read the notes", draft: box.draft })).toMatchObject({ how: "sent" });
        const last = await until(() => m.engine.runtimes.get(id)!.session.messages.find((msg) =>
            msg.role === "user" && msg.content.some((part) => part.type === "text" && part.text === "Read the notes"),
        ));
        expect(last.role === "user" && last.content.find((part) => part.type === "file")).toMatchObject({ kind: "saved", name: "Pasted text.txt" });
        expect(attachments()).toHaveLength(0);
    } finally {
        await end();
    }
}, 20_000);

test("a bang in a side chat stays in the question and has no terminal badge or rewind", async () => {
    const { m, id, p, aside, end } = await fixture();
    try {
        const { id: chat } = await m.handle("session.sideChat", { id });
        await until(() => aside()?.id === chat);
        p.tell("open", "child", "session", JSON.stringify({ id: chat }));
        p.tell("open", "childbox", "box", JSON.stringify({ id: chat }));
        const text = "!echo example";
        const handle = m.engine.handle;
        let message: any;
        m.engine.handle = (c, method, params) => {
            if (method === "session.send") message = params;
            return handle.call(m.engine, c, method, params);
        };
        await p.run("submit", { id: chat, text });
        const turn = await until(() => p.views.get("child")?.turns?.[0]);
        p.tell("open", "row", "turn", JSON.stringify({ session: chat, turn }));
        const prompt = await until(() => p.views.get("row")?.prompt);
        expect(message).toMatchObject({ id: chat, text, literal: true });
        expect(prompt.text).toBe(text);
        expect(prompt.shell).toBeUndefined();
        expect(prompt.rewind).toBeUndefined();
        await until(() => aside().answer);
        expect(m.engine.runtimes.get(chat)?.session.messageCount).toBeGreaterThanOrEqual(2);
    } finally {
        await end();
    }
}, 20_000);

test("a refused first question goes back in its own box, above the next message", async () => {
    const { m, id, p, aside, end } = await fixture();
    const gate = Promise.withResolvers<void>();
    try {
        const handle = m.engine.handle;
        m.engine.handle = async (c, method, params) => {
            if (method === "session.send") {
                await gate.promise;
                throw new Error("Question refused");
            }
            return handle.call(m.engine, c, method, params);
        };
        const opening = p.run("aside.ask", { id, text: "First" });
        const chat = await until(() => aside()?.id);
        p.tell("open", "follow", "box", JSON.stringify({ id: chat }));
        await p.run("typed", { id: chat, text: "Second" });
        gate.resolve();
        // The first field can clear now the conversation has both messages.
        expect(await opening).toBeTrue();
        expect(p.views.get("follow").text).toMatch(/^First\s+Second$/);
        expect(p.views.get("box").text).toBe("");
        expect(p.views.get("toasts").some((t: any) => t.text.includes("Question refused"))).toBeTrue();
    } finally {
        gate.resolve();
        await end();
    }
}, 20_000);

test("a refused close stays open and a repeated tap only closes the chat once", async () => {
    const { m, id, p, aside, again, end } = await fixture();
    const gate = Promise.withResolvers<void>();
    try {
        const { id: chat } = await m.handle("session.sideChat", { id });
        await until(() => aside()?.id === chat);
        const handle = m.engine.handle;
        let count = 0;
        m.engine.handle = async (c, method, params) => {
            if (method === "session.closeSideChat") {
                if (++count === 1) throw new Error("Still open");
                await gate.promise;
            }
            return handle.call(m.engine, c, method, params);
        };
        await p.run("aside.close", { id, chat });
        expect(aside()?.id).toBe(chat);
        expect(again()).toBeUndefined();
        expect(p.views.get("toasts").some((t: any) => t.text.includes("Still open"))).toBeTrue();
        const a = p.run("aside.close", { id, chat });
        await until(() => count === 2);
        await p.run("aside.close", { id, chat });
        gate.resolve();
        await a;
        await until(again);
        expect(count).toBe(2);
        expect(p.views.get("toasts").filter((t: any) => t.text === "Side chat closed")).toHaveLength(1);
    } finally {
        gate.resolve();
        await end();
    }
}, 20_000);

test("a superseded chat's buttons cannot attach from or close its replacement, and its Undo is retired", async () => {
    const { m, id, p, aside, attachments, again, end } = await fixture();
    try {
        const { id: chat } = await m.handle("session.sideChat", { id, text: "First" });
        await until(() => aside()?.id === chat && aside().answer);
        await p.run("aside.close", { id, chat });
        const undo = await until(again);
        const { id: next } = await m.handle("session.sideChat", { id, text: "Second" });
        await until(() => aside()?.id === next && aside().answer);
        await p.run("aside.bring", { id, chat });
        await p.run("aside.close", { id, chat });
        expect(attachments()).toEqual([]);
        expect(m.engine.runtimes.get(id)!.sideChat).toBe(next);
        expect(again()).toBeUndefined();
        await p.run("toast.do", { id: undo.id });
        expect(aside().id).toBe(next);
        await p.run("aside.bring", { id, chat: next });
        expect(attachments()).toHaveLength(1);
    } finally {
        await end();
    }
}, 20_000);

test("a late session.open cannot take a newer chat off the screen", async () => {
    const { m, id, p, aside, end } = await fixture();
    const gate = Promise.withResolvers<void>();
    let waiting = false;
    try {
        const handle = m.engine.handle;
        m.engine.handle = async (c, method, params) => {
            const result = await handle.call(m.engine, c, method, params);
            if (method === "session.open" && params.id !== id && !waiting) {
                waiting = true;
                await gate.promise;
            }
            return result;
        };
        const { id: first } = await m.handle("session.sideChat", { id });
        await until(() => waiting);
        await m.handle("session.closeSideChat", { id, chat: first });
        const { id: next } = await m.handle("session.sideChat", { id });
        await until(() => aside()?.id === next);
        gate.resolve();
        await m.handle("session.send", { id: next, text: "Current" });
        await until(() => m.engine.runtimes.get(next)?.session.messageCount! >= 2);
        await until(() => aside()?.answer || aside()?.opening);
        expect(aside().id).toBe(next);
        expect(aside().answer).toBeTrue();
    } finally {
        gate.resolve();
        await end();
    }
}, 20_000);

test("a refused open explains why, and Retry opens that same chat", async () => {
    const { m, id, p, aside, end } = await fixture();
    try {
        const handle = m.engine.handle;
        let reads = 0;
        m.engine.handle = async (c, method, params) => {
            if (method === "session.open" && params.id !== id && ++reads === 1) throw new Error("Cannot open this chat");
            return handle.call(m.engine, c, method, params);
        };
        const { id: chat } = await m.handle("session.sideChat", { id });
        await until(() => aside()?.error || p.views.get("toasts").some((t: any) => t.text.includes("Cannot open this chat")));
        expect(aside().error).toContain("Cannot open this chat");
        expect(aside().opening).toBeFalsy();
        await p.run(aside().retry[0], aside().retry[1]);
        await until(() => aside().id === chat);
        expect(reads).toBe(2);
    } finally {
        await end();
    }
}, 20_000);

test("a disconnect keeps the last answer, then a replacement on the machine takes its place", async () => {
    const { m, id, p, aside, end } = await fixture();
    try {
        const { id: chat } = await m.handle("session.sideChat", { id, text: "First" });
        await until(() => aside()?.id === chat && aside().answer);
        p.away = true;
        p.tell("line", [m.id], true);
        p.drop();
        await until(() => p.views.get("session")?.conn !== "open");
        expect(aside()?.id).toBe(chat);
        expect(aside()?.answer).toBeTrue();
        await m.handle("session.closeSideChat", { id, chat });
        const { id: next } = await m.handle("session.sideChat", { id, text: "Second" });
        expect(aside()?.id).toBe(chat);
        p.away = false;
        p.tell("line", [], false);
        await until(() => aside()?.id === next && aside().answer);
        expect(aside()?.error).toBeUndefined();
        await p.run("aside.close", { id, chat });
        expect(m.engine.runtimes.get(id)!.sideChat).toBe(next);
    } finally {
        await end();
    }
}, 20_000);

test("a final status update for the same chat after the close reply keeps Undo", async () => {
    const { m, id, p, aside, again, end } = await fixture();
    try {
        const { id: chat } = await m.handle("session.sideChat", { id });
        await until(() => aside()?.id === chat);
        const handle = m.engine.handle;
        // The reply arrives before the parent's last two updates and its close.
        m.engine.handle = async (c, method, params) =>
            method === "session.closeSideChat" ? null : handle.call(m.engine, c, method, params);
        await p.run("aside.close", { id, chat });
        const undo = await until(again);
        m.engine.handle = handle;
        const parent = m.engine.runtimes.get(id)!;
        parent.sideChatChanged(chat, "running");
        await until(() => p.views.get("session").sideChat?.status === "running");
        expect(again()).toEqual(undo);
        parent.sideChatChanged(chat, "idle");
        await until(() => !p.views.get("session").sideChat?.status);
        await m.handle("session.closeSideChat", { id, chat });
        await until(() => !aside()?.id);
        expect(again()).toEqual(undo);
        await p.run("toast.do", { id: undo.id });
        await until(() => aside()?.id === chat);
    } finally {
        await end();
    }
}, 20_000);

test("a phone stash choice follows its message and can't be used twice", async () => {
    const { id, p, end } = await fixture();
    try {
        const box = () => p.views.get("box");
        const put = async (text: string) => {
            await p.run("typed", { id, text });
            await p.run("stash", { id });
            await until(() => box().stashes[0]?.text === text);
        };
        await put("First");
        const picked = box().stashes[0];
        await put("Next");
        await p.run("typed", { id, text: "Still writing" });
        await p.run("unstash", { id, ...picked });
        expect(box().text).toBe("First");
        expect(box().stashes.map((s: any) => s.text)).toEqual(["Still writing", "Next"]);
        await p.run("unstash", { id, ...picked, drop: true });
        expect(box().stashes.map((s: any) => s.text)).toEqual(["Still writing", "Next"]);
        const next = box().stashes[1];
        await put("Next");
        expect(box().stashes).toHaveLength(3);
        expect(next.key).not.toBe(box().stashes[0].key);
        await p.run("unstash", { id, ...next, drop: true });
        expect(box().stashes.map((s: any) => s.text)).toEqual(["Next", "Still writing"]);
    } finally {
        await end();
    }
}, 20_000);

test("a replacement also retires a queued Undo, leaving the other actions alone", async () => {
    const { m, id, p, aside, again, end } = await fixture();
    try {
        const { id: chat } = await m.handle("session.sideChat", { id });
        await until(() => aside()?.id === chat);
        for (const text of ["One", "Two"]) {
            await p.run("typed", { id, text });
            await p.run("stash", { id });
            const key = p.views.get("box").stashes[0].key;
            await p.run("unstash", { id, key, drop: true });
        }
        const occupied = p.views.get("toasts");
        expect(occupied.map((t: any) => t.text)).toEqual(["Stash discarded", "Stash discarded"]);
        await p.run("aside.close", { id, chat });
        await until(() => !aside()?.id);
        expect(again()).toBeUndefined();
        const { id: next } = await m.handle("session.sideChat", { id });
        await until(() => aside()?.id === next);
        expect(p.views.get("toasts")).toEqual(occupied);
        await p.run("toast.dismiss", { id: occupied[0].id });
        expect(again()).toBeUndefined();
        expect(p.views.get("toasts")).toEqual([occupied[1]]);
    } finally {
        await end();
    }
}, 20_000);
