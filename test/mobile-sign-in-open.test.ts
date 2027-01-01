// A sign-in's page opens by itself for the press that asked for it, and for nothing else (mobile/core/src/sign-in-open.ts).
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createContext, runInContext } from "vm";
import { buildCore } from "../mobile/core/build";

const root = join(import.meta.dir, "..");
const dir = mkdtempSync(join(tmpdir(), "cavvy-sign-in-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const entry = join(dir, "entry.ts");
writeFileSync(entry, `import { fire } from ${JSON.stringify(join(root, "mobile/core/src/shims.ts"))};
import { createSignal } from ${JSON.stringify(join(root, "gui/node_modules/solid-js/dist/solid.js"))};
import { dropCard, dropPage, openPageOf } from ${JSON.stringify(join(root, "mobile/core/src/sign-in-open.ts"))};
const [state, setState] = createSignal({ interactions: [] });
Object.assign(globalThis, { press: (of) => openPageOf("s", of, state), show: (interactions, watches) => setState({ interactions, watches: watches?.map((id) => ({ id })) }), dropCard, dropPage, fire });`);
const script = readFileSync((await buildCore({ entry, outdir: dir })).path, "utf8");

const url = "https://signin.example.com/a";
const card = (id: string, more: object = {}) => ({ kind: "signin", id, target: "aws", step: "paste", url, ...more });
let opened: string[], timers: Map<number, number>, now: number, phone: any;
/** Lets that much time go by. */
const pass = async (ms: number) => {
    await Bun.sleep(0);
    now += ms;
    for (const [id, at] of [...timers]) if (at <= now && timers.delete(id)) phone.fire(id);
    await Bun.sleep(0);
};
beforeEach(() => {
    opened = [];
    timers = new Map();
    now = 0;
    const nothing = () => {};
    phone = createContext({
        console, boot: { storage: {}, name: "Phone" },
        native: {
            log: nothing, store: nothing, emit: nothing, done: nothing, wsOpen: nothing, wsSend: nothing, wsClose: nothing, random: (n: number) => "ab".repeat(n),
            timer: (id: number, ms: number) => timers.set(id, now + ms), clearTimer: (id: number) => timers.delete(id),
            ask: (_: number, op: string, json: string) => op === "open" && opened.push(JSON.parse(json).url),
        },
    });
    runInContext(script, phone);
});

test("opens once, when its page has come", async () => {
    phone.show([card("a", { step: "ask" })]);
    phone.press({ card: "a" });
    phone.show([card("a", { step: "ask", busy: true })]);
    await pass(400);
    expect(opened).toEqual([]);
    phone.show([card("a")]);
    await pass(400);
    expect(opened).toEqual([url]);
    phone.show([card("a", { url: `${url}2` })]);
    await pass(400);
    expect(opened).toEqual([url]);
});

test("one put off opens when its card comes, however long the machine looks first, and not another's", async () => {
    phone.show([], ["sign-in::aws"]);
    phone.press({ watch: "sign-in::aws" });
    await pass(30_000);
    phone.show([card("b", { target: "gh" })], ["sign-in::aws"]);
    await pass(400);
    expect(opened).toEqual([]);
    phone.show([card("c", { step: "ask", busy: true })], ["sign-in::aws"]);
    phone.show([card("c")], ["sign-in::aws"]);
    await pass(400);
    expect(opened).toEqual([url]);
});

test("one put off that turned out signed in isn't waited for: the next card is somebody else's", async () => {
    phone.show([], ["sign-in::aws"]);
    phone.press({ watch: "sign-in::aws" });
    phone.show([], []);
    await pass(100);
    phone.show([card("b")], []);
    await pass(400);
    expect(opened).toEqual([]);
    // Both heard at once, back from no connection.
    phone.show([], ["sign-in::aws"]);
    phone.press({ watch: "sign-in::aws" });
    phone.show([card("b")], []);
    await pass(400);
    expect(opened).toEqual([]);
});

test("a press the machine didn't take lets go of its own page only", async () => {
    phone.show([card("a", { step: "ask" }), card("b", { step: "ask" })]);
    const a = phone.press({ card: "a" });
    phone.press({ card: "b" });
    a();
    phone.show([card("b")]);
    await pass(400);
    expect(opened).toEqual([url]);
});

test("another link, or Later on another card, leaves it; its own page by hand, or its own Later, doesn't", async () => {
    const start = () => (phone.show([card("a", { step: "ask", busy: true })]), phone.press({ card: "a" }));
    start();
    phone.dropPage("https://example.com");
    phone.dropCard("s", "b");
    phone.dropCard("other", "a");
    phone.show([card("a")]);
    await pass(400);
    expect(opened).toEqual([url]);
    start();
    phone.show([card("a")]);
    phone.dropPage(url);
    await pass(400);
    start();
    phone.dropCard("s", "a");
    phone.show([card("a")]);
    await pass(400);
    expect(opened).toEqual([url]);
});

test("picking one that takes a token has no page to wait for", async () => {
    phone.show([card("a", { step: "list" })]);
    phone.press({ card: "a" });
    phone.show([card("a", { step: "token", url: undefined })]);
    await pass(100);
    // Another window went back, and picked one with a page.
    phone.show([card("a", { step: "ask", busy: true })]);
    phone.show([card("a")]);
    await pass(400);
    expect(opened).toEqual([]);
});
