// The phone's actual WebSocket shim, with its native callbacks and clock under test control.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createContext, runInContext } from "vm";
import { buildCore } from "../mobile/core/build";

const dir = mkdtempSync(join(tmpdir(), "cavvy-socket-"));
let script: string;
beforeAll(async () => { script = readFileSync((await buildCore({ outdir: dir })).path, "utf8"); }, 30_000);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function start(waitForConnection?: (finish: () => void) => void) {
    const timers = new Map<number, number>();
    const sent: string[] = [], pings: number[] = [], closed: number[] = [];
    const bytes = { list: 0, window: 0, sent: 0, heard: 0 };
    let id = 0;
    const native = {
        log() {}, store() {}, random: (n: number) => "ab".repeat(n),
        timer: (id: number, ms: number) => timers.set(id, ms),
        clearTimer: (id: number) => timers.delete(id),
        wsOpen(n: number) { id = n; },
        wsSend: (_: number, text: string) => sent.push(text),
        wsPing: (n: number) => pings.push(n),
        wsClose: (n: number) => closed.push(n),
        ask(n: number, op: string, params: string) {
            if (op !== "received") return;
            const answer = () => ctx.phone.answer(n, true, JSON.stringify(bytes));
            if (waitForConnection && JSON.parse(params).ifQuiet === bytes.heard) waitForConnection(answer);
            else answer();
        },
    };
    const ctx = createContext({ native, boot: { storage: {}, name: "Phone" } });
    runInContext(script, ctx);
    runInContext("let now = 0; Date.now = () => now", ctx);
    return {
        bytes, sent, pings, closed, phone: ctx.phone,
        idle: () => runInContext("now += 60000", ctx),
        advance: (ms: number) => runInContext(`now += ${ms}`, ctx),
        socket(path = "", open = true) {
            const ws = new ctx.WebSocket("ws://127.0.0.1:1234/ws" + path);
            if (open) ctx.phone.socket(id, "open", "");
            return { id, ws };
        },
        async fire() {
            for (const id of [...timers.keys()]) if (timers.delete(id)) ctx.phone.fire(id);
            await Bun.sleep(0);
        },
    };
}

test("after idle, one check goes alongside the requests and stops on any answer", async () => {
    const p = start(), { id, ws } = p.socket();
    p.idle();
    ws.send("one");
    ws.send("two");
    expect(p.pings).toEqual([id]);
    expect(p.sent).toEqual(["one", "two"]);
    p.phone.socket(id, "message", "answer");
    await p.fire();
    expect(p.closed).toEqual([]);
    p.idle();
    ws.send("three");
    await p.fire();
    expect(p.closed).toEqual([id]);
    p.phone.socket(id, "open", "");
    expect(ws.readyState).toBe(ws.CLOSED);
});

test("a fresh chat or list can go silent after the upgrade but before its first answer", async () => {
    for (const path of ["", "?first=ask"]) {
        const p = start(), { id, ws } = p.socket(path);
        ws.send("first");
        ws.send("second");
        expect(p.sent).toEqual(["first", "second"]);
        expect(p.pings).toEqual([]);
        await p.fire();
        expect(p.pings).toEqual([id]);
        expect(p.closed).toEqual([]);
        await p.fire();
        expect(p.closed).toEqual([id]);
        expect(p.sent).toEqual(["first", "second"]);
    }
});

test("a prompt reply cancels the check; a slow or sleeping socket isn't closed over it", async () => {
    const p = start(), { id, ws } = p.socket();
    ws.send("first");
    p.phone.socket(id, "message", "answer");
    await p.fire();
    expect(p.pings).toEqual([]);
    ws.send("second");
    await p.fire();
    expect(p.pings).toEqual([id]);
    p.bytes.window++;
    await p.fire();
    p.phone.socket(id, "message", "the rest of the answer");
    ws.send("third");
    p.phone.shown(false);
    await p.fire();
    expect(p.pings).toEqual([id]);
    expect(p.closed).toEqual([]);
});

test("a fast answer on the other stream shortens a stalled send, a slow one gets the full wait", async () => {
    for (const roundTrip of [0, 300, 900]) {
        const p = start(), chat = p.socket(), list = p.socket("?first=ask");
        p.idle();
        chat.ws.send("one");
        chat.ws.send("two");
        expect(p.pings).toEqual([chat.id, list.id]);
        expect(p.sent).toEqual(["one", "two"]);
        p.advance(roundTrip);
        p.phone.socket(list.id, "pong", "");
        await p.fire();
        if (roundTrip === 900) {
            expect(p.closed).toEqual([]);
            await p.fire();
        }
        expect(p.closed).toEqual([chat.id]);
    }
});

test("a partial answer keeps its check after a pong, and none after the last answer", async () => {
    for (const complete of [false, true]) {
        const p = start(), { id, ws } = p.socket();
        let pending = 2;
        ws.waiting = () => pending > 0;
        ws.onmessage = () => pending--;
        ws.send("first");
        ws.send("second");
        p.advance(500);
        p.phone.socket(id, "message", "first");
        p.advance(700);
        await p.fire();
        expect(p.pings).toEqual([]);
        if (complete) p.phone.socket(id, "message", "second");
        p.advance(500);
        await p.fire();
        expect(p.pings).toEqual(complete ? [] : [id]);
        if (!complete) {
            p.phone.socket(id, "pong", "");
            p.advance(2399);
            await p.fire();
            expect(p.pings).toEqual([id]);
            p.advance(1);
            await p.fire();
            expect(p.pings).toEqual([id, id]);
            p.phone.socket(id, "message", "second");
        }
        p.advance(5000);
        await p.fire();
        expect(p.pings).toEqual(complete ? [] : [id, id]);
        expect(p.closed).toEqual([]);
    }
});

test("checks back off for a slow request, reset on a new one and stop during sleep", async () => {
    const p = start(), { id, ws } = p.socket("?first=ask");
    ws.waiting = () => true;
    ws.send("one");
    for (const delay of [1200, 2400, 4800, 9600, 15000, 15000]) {
        const count = p.pings.length;
        p.advance(delay - 1);
        await p.fire();
        expect(p.pings).toHaveLength(count);
        p.advance(1);
        await p.fire();
        expect(p.pings).toHaveLength(count + 1);
        p.phone.socket(id, "pong", "");
    }
    ws.send("two");
    p.advance(1200);
    await p.fire();
    expect(p.pings).toHaveLength(7);
    p.phone.socket(id, "pong", "");
    p.phone.shown(false);
    p.advance(60_000);
    await p.fire();
    expect(p.pings).toHaveLength(7);
    expect(p.closed).toEqual([]);
});

test("an answer on the list just before the check cannot shorten the wait", async () => {
    const p = start(), chat = p.socket(), list = p.socket("?first=ask");
    p.idle();
    p.phone.socket(list.id, "message", "earlier");
    chat.ws.send("one");
    await p.fire();
    expect(p.closed).toEqual([]);
    p.phone.socket(list.id, "pong", "");
    await p.fire();
    expect(p.closed).toContain(chat.id);
});

test("two silent sockets wait for the connection verdict before retrying, unless traffic resumes", async () => {
    for (const back of [false, true]) {
        const pending: (() => void)[] = [];
        const p = start((finish) => pending.push(finish)), chat = p.socket(), list = p.socket("?first=ask");
        p.bytes.heard = 501;
        p.phone.online();
        expect(p.pings).toEqual([chat.id, list.id]);
        await p.fire();
        expect(pending).toHaveLength(0);
        if (back) p.bytes.heard++;
        await p.fire();
        if (back) {
            // Traffic has only just come back. A late answer keeps the chat,
            // but the list gets only one extra chance.
            expect(pending).toHaveLength(0);
            expect(p.closed).toEqual([]);
            p.phone.socket(chat.id, "pong", "");
            p.bytes.heard++;
            await p.fire();
            expect(p.closed).toEqual([list.id]);
        } else {
            expect(pending).toHaveLength(2);
            expect(p.closed).toEqual([]);
            // Even a late reply beats the timeout while the check finishes.
            p.phone.socket(chat.id, "message", "reply");
            for (const finish of pending) finish();
            await Bun.sleep(0);
            expect(p.closed).toEqual([list.id]);
        }
    }
});

test("a link answering throughout doesn't prolong two stalled sockets", async () => {
    const p = start(), chat = p.socket(), list = p.socket("?first=ask");
    p.phone.online();
    p.bytes.heard++;
    await p.fire();
    expect(p.closed).toEqual([]);
    p.bytes.heard++;
    await p.fire();
    expect(p.closed).toEqual([chat.id, list.id]);
});

test("even with a quick answer on the list, a large chat in flight finishes on its original socket", async () => {
    const p = start(), chat = p.socket(), list = p.socket("?first=ask");
    p.phone.online();
    p.advance(300);
    p.phone.socket(list.id, "pong", "");
    p.bytes.window += 500;
    await p.fire();
    expect(p.closed).toEqual([]);
    p.phone.socket(chat.id, "message", "complete");
    await p.fire();
    expect(p.closed).toEqual([]);
});

test("while sending a large paste, both pongs can be behind the upload", async () => {
    const p = start(), chat = p.socket(), list = p.socket("?first=ask");
    const ack = Promise.withResolvers<void>();
    chat.ws.send("x".repeat(85_000));
    const sent = chat.ws.uploading(ack.promise);
    p.phone.shown(false);
    p.phone.shown(true);
    p.advance(2000);
    p.bytes.sent += 24_000;
    p.bytes.heard += 90;
    await p.fire();
    expect(p.closed).toEqual([]);
    // The last packets have left the phone. Only acknowledgements are coming back.
    p.advance(4000);
    p.bytes.heard += 440;
    await p.fire();
    expect(p.closed).toEqual([]);
    p.phone.socket(list.id, "pong", "");
    p.phone.socket(chat.id, "message", "accepted");
    ack.resolve();
    await sent;
    await p.fire();
    expect(p.closed).toEqual([]);
    expect(p.sent).toHaveLength(1);
    // Later traffic on a different stream can't keep a stalled chat alive.
    p.phone.online();
    p.advance(300);
    p.phone.socket(list.id, "pong", "");
    p.bytes.sent += 24_000;
    p.bytes.heard += 440;
    await p.fire();
    expect(p.closed).toEqual([chat.id]);
});

test("a large send alone, retransmissions and a keepalive do not postpone recovery", async () => {
    for (const [sent, heard] of [[0, 0], [65_000, 0], [60, 34]] as const) {
        const p = start(), chat = p.socket();
        chat.ws.send("x".repeat(85_000));
        chat.ws.uploading(new Promise(() => {}));
        await p.fire();
        Object.assign(p.bytes, { sent, heard });
        await p.fire();
        expect(p.closed).toEqual([chat.id]);
        expect(p.sent).toHaveLength(1);
    }
});

test("a slow transfer keeps its socket and can't mask a stalled one on the same port", async () => {
    const p = start(), chat = p.socket(), list = p.socket("?first=ask"), pictures = p.socket("?answers");
    p.phone.shown(false);
    p.phone.shown(true);
    p.phone.online();
    expect(p.pings).toEqual([chat.id, list.id]);
    p.bytes.window += 300;
    await p.fire();
    expect(p.closed).toEqual([]);
    p.bytes.window += 500;
    await p.fire();
    expect(p.closed).toEqual([]);
    p.phone.socket(chat.id, "pong", "");
    p.bytes.window += 4096;
    await p.fire();
    expect(p.closed).toEqual([list.id]);
    expect(pictures.ws.readyState).toBe(pictures.ws.OPEN);
});

test("sleep cancels the deadline, an interrupted handshake can finish or time out on return", async () => {
    const p = start(), chat = p.socket();
    p.phone.online();
    p.phone.shown(false);
    await p.fire();
    expect(p.closed).toEqual([]);
    const slow = p.socket("", false), stuck = p.socket("?first=ask", false);
    p.phone.shown(true);
    expect(p.pings).toEqual([chat.id, chat.id]);
    p.phone.socket(slow.id, "open", "");
    p.phone.socket(chat.id, "pong", "");
    await p.fire();
    expect(p.closed).toEqual([stuck.id]);
});

test("a fresh handshake that never opens is replaced even without another trip out of the app", async () => {
    const p = start(), hung = p.socket("", false);
    const closes: number[] = [];
    hung.ws.onclose = (e: { code: number }) => closes.push(e.code);
    await p.fire();
    expect(p.closed).toEqual([hung.id]);
    expect(p.pings).toEqual([]);
    p.phone.socket(hung.id, "close", "1000");
    expect(closes).toEqual([1006]);
});
