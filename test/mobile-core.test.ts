// The phone's core as the phone runs it: the built script in an engine with nothing of a browser's, only what Swift
// gives it (mobile/core/src/shims.ts `Native`). And its small parts that have rules of their own.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createContext, runInContext } from "vm";
import { qrCode } from "../gui/src/lib/qr";
import { buildCore } from "../mobile/core/build";

const dir = mkdtempSync(join(tmpdir(), "cavvy-core-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe("the core on its own", () => {
    const views = new Map<string, any>();
    const kept = new Map<string, string | null>();
    const asked: { op: string; params: any }[] = [];
    const logs: string[] = [];
    const done = new Map<number, { ok: boolean; v: any }>();
    /** What Swift says to what it's asked, by what's asked. */
    const answers: Record<string, (p: any) => unknown> = {};
    let calls = 0;
    let last = { n: 0, op: "" };
    const call = async (name: string, p: object = {}) => {
        const id = ++calls;
        runInContext(`phone.call(${id}, ${JSON.stringify(name)}, ${JSON.stringify(JSON.stringify(p))})`, ctx);
        for (let i = 0; i < 20 && !done.has(id); i++) await settle();
        return done.get(id);
    };
    let ctx: ReturnType<typeof createContext>;
    let fires: (() => void)[] = [];
    const settle = async () => {
        for (let i = 0; i < 50; i++) {
            const due = fires;
            fires = [];
            for (const f of due) f();
            await Bun.sleep(1);
        }
    };

    beforeAll(async () => {
        const script = readFileSync((await buildCore({ outdir: dir })).path, "utf8");
        const none = Object.fromEntries(["fetch", "WebSocket", "TextDecoder", "TextEncoder", "Blob", "File", "localStorage", "document", "window", "navigator", "crypto", "performance", "setTimeout", "setInterval", "clearTimeout", "clearInterval", "queueMicrotask", "URL", "URLSearchParams", "AbortController"].map((k) => [k, undefined]));
        const native = {
            log: (t: string) => logs.push(t),
            // What's asked for within the test's time: the rest is a phone's to wait for.
            timer: (id: number, ms: number) => ms <= 50 && fires.push(() => runInContext(`phone.fire(${id})`, ctx)),
            clearTimer: () => {}, wsOpen: () => {}, wsSend: () => {}, wsClose: () => {},
            store: (k: string, v: string | null) => kept.set(k, v),
            random: (n: number) => "ab".repeat(n),
            emit: (v: string, json: string) => views.set(v, JSON.parse(json)),
            done: (id: number, ok: boolean, json: string) => done.set(id, { ok, v: JSON.parse(json) }),
            ask: (n: number, op: string, json: string) => {
                const params = JSON.parse(json);
                asked.push({ op, params });
                last = { n, op };
                const a = answers[op]?.(params);
                if (a !== undefined) fires.push(() => runInContext(`phone.answer(${n}, true, ${JSON.stringify(JSON.stringify(a))})`, ctx));
            },
        };
        const mac = { key: "Mac", name: "Mac", id: "a".repeat(64), platform: "darwin" };
        ctx = createContext({ ...none, native, boot: { storage: { "phone.machines": JSON.stringify([mac]), "cavvy.usage": "[]", "cavvy.limits": JSON.stringify({ Mac: { limits: [], providers: [] } }) }, name: "Phone", locale: "en-US" } });
        for (const k of Object.keys(none)) runInContext(`delete globalThis.${k}`, ctx);
        runInContext(script, ctx);
        runInContext("phone.start()", ctx);
        runInContext(`phone.open("v1", "sessions", "{}"); phone.open("v2", "page:settings", "{}")`, ctx);
        await settle();
    }, 30_000);

    test("starts, connects to the machines it knows, and says what the first screen shows", () => {
        expect(logs.filter((l) => /error|exception|not defined|undefined is not/i.test(l))).toEqual([]);
        expect(asked.find((a) => a.op === "connect")?.params.id).toBe("a".repeat(64));
        expect(views.get("v1")).toMatchObject({ rows: [], early: true, machines: [{ key: "Mac", kind: "mac", up: false, note: "Connecting" }] });
        expect(JSON.stringify(views.get("v2"))).toContain("Mac");
    });

    test("dictation cannot choose between paired Macs with the same display name", async () => {
        const destinations = async () => (await call("speechMacs"))?.v;
        const id = "f".repeat(64);
        answers.pair = () => ({ id, platform: "macos", name: "Mac" });
        const key = (await call("pair", { url: "second" }))?.v.key;
        try {
            const both = await destinations();
            expect(both).toHaveLength(2);
            expect(both).toMatchObject([{ ambiguous: true, online: false }, { ambiguous: true, online: false }]);
            await call("machine.rename", { key, name: "Ｍa\u200Bc" });
            expect(await destinations()).toMatchObject([{ ambiguous: true }, { ambiguous: true }]);
            await call("machine.rename", { key, name: "Kitchen" });
            expect(await destinations()).toMatchObject([{ name: "Mac", ambiguous: false }, { id, name: "Kitchen", ambiguous: false }]);
        } finally {
            await call("machine.remove", { key });
            delete answers.pair;
        }
    });

    test("a server two computers brought stays while one has it, and one removed here stays away", async () => {
        const card = (name: string, c: string) => ({ name, id: c.repeat(64), platform: c === "b" || c === "d" ? "linux" : "darwin" });
        const names = () => views.get("v1").machines.map((m: any) => m.name);
        const brings: Record<string, string[]> = { ["a".repeat(64)]: ["Box", "Other"], ["c".repeat(64)]: ["Box"] };
        const of: Record<string, object> = { Box: card("Box", "b"), Other: card("Other", "d") };
        answers.machines = (p) => ({ machines: brings[p.id]!.map((n) => of[n]), names: brings[p.id], waiting: [] });
        answers.pair = (p) => (p.url === "studio" ? card("Studio", "c") : card("Mac", "a"));
        await call("pair", { url: "studio" });
        await call("machine.ask", { key: "Mac" });
        await call("machine.ask", { key: "Studio" });
        expect(names()).toEqual(["Mac", "Studio", "Box", "Other"]);
        // Named here, it's still the one its Mac calls "Box", also while that Mac can't reach it.
        await call("machine.rename", { key: "Box", name: "Mine" });
        answers.machines = (p) => ({ machines: [], names: [...brings[p.id]!, "Far"], waiting: [{ name: "Box", why: "away" }, { name: "Far", why: "away" }] });
        await call("machine.ask", { key: "Mac" });
        expect(names()).toEqual(["Mac", "Studio", "Mine", "Other"]);
        // Said once: only the one this phone doesn't have waits for that Mac to reach it.
        expect(views.get("v1").machines[0].waiting.map((w: any) => w.name)).toEqual(["Far"]);
        await call("machine.remove", { key: "Mac" });
        expect(names()).toEqual(["Studio", "Mine"]);
        // What it used and its accounts aren't shown any more.
        expect(kept.get("cavvy.usage")).toBeNull();
        expect(kept.get("cavvy.limits")).toBe("{}");
        answers.machines = (p) => ({ machines: brings[p.id]!.map((n) => of[n]), names: brings[p.id], waiting: [] });
        await call("machine.remove", { key: "Box" });
        await call("machine.ask", { key: "Studio" });
        expect(names()).toEqual(["Studio"]);
        // One that knows it by another name, and one that no longer has it.
        await call("pair", { url: "mac" });
        await call("pair", { url: "studio" });
        const was = of.Box!;
        answers.machines = (p) => (p.id[0] === "a" ? { machines: [was], names: ["Box"], waiting: [] } : { machines: [{ ...was, name: "Den" }], names: ["Den"], waiting: [] });
        await call("machine.ask", { key: "Mac" });
        await call("machine.ask", { key: "Studio" });
        await call("machine.rename", { key: "Box", name: "Mine" });
        await call("machine.remove", { key: "Mac" });
        answers.machines = () => ({ machines: [], names: ["Den"], waiting: [] });
        await call("machine.ask", { key: "Studio" });
        expect(names()).toEqual(["Studio", "Mine"]);
        await call("pair", { url: "mac" });
        answers.machines = (p) => (p.id[0] === "a" ? { machines: [was], names: ["Box"], waiting: [] } : { machines: [], names: [], waiting: [] });
        await call("machine.ask", { key: "Mac" });
        await call("machine.ask", { key: "Studio" });
        expect(names()).toEqual(["Studio", "Mine", "Mac"]);
        answers.machines = () => ({ machines: [], names: [], waiting: [] });
        await call("machine.ask", { key: "Mac" });
        expect(names()).toEqual(["Studio", "Mac"]);
        await call("machine.remove", { key: "Mac" });
        answers.machines = (p) => ({ machines: brings[p.id]!.map((n) => of[n]), names: brings[p.id], waiting: [] });
        // Paired with again, what it brings is wanted again.
        await call("pair", { url: "studio" });
        await call("machine.ask", { key: "Studio" });
        expect(names()).toEqual(["Studio", "Box"]);
        await call("machine.remove", { key: "Studio" });
        await call("pair", { url: "mac" });
        expect(names()).toEqual(["Mac"]);
        // Another server by the name one had: the old one isn't there any more.
        answers.machines = () => ({ machines: [card("Box", "b")], names: ["Box"], waiting: [] });
        await call("machine.ask", { key: "Mac" });
        answers.machines = () => ({ machines: [card("Box", "e")], names: ["Box"], waiting: [] });
        await call("machine.ask", { key: "Mac" });
        expect(names()).toEqual(["Mac", "Box"]);
        expect(JSON.parse(kept.get("phone.machines")!).map((m: any) => m.id[0])).toEqual(["a", "e"]);
        // Even a Mac brought by another computer can't receive a recording.
        expect((await call("speechMacs"))?.v).toMatchObject([{ name: "Mac", ambiguous: false }]);
        // Removed while it was being asked: what it still says brings nothing back.
        delete answers.machines;
        const asking = call("machine.ask", { key: "Mac" });
        await settle();
        await call("machine.remove", { key: "Mac" });
        runInContext(`phone.answer(${last.n}, true, ${JSON.stringify(JSON.stringify({ machines: [card("Box", "e")], names: ["Box"], waiting: [] }))})`, ctx);
        await asking;
        expect(names()).toEqual([]);
        await call("pair", { url: "mac" });
    });

    test("what was written for a question isn't sent to what came after it", async () => {
        await call("typed", { text: "half a thought" });
        // The box on screen was a card's, and it's gone: nothing is sent, and what the box had is still there.
        expect((await call("submit", { text: "yes, the second", ask: "card-1" }))?.v).toEqual({ how: "kept" });
        runInContext(`phone.open("v3", "box", "{}"); phone.open("v4", "toasts", "{}")`, ctx);
        await settle();
        expect(views.get("v3").text).toBe("half a thought");
        expect(JSON.stringify(views.get("v4"))).toContain("Already answered");
        // A file goes to the draft it was picked for, wherever the box is by the time it's read.
        await call("attach", { name: "a.txt", type: "text/plain", data: btoa("hi"), draft: "home@Elsewhere" });
        expect(views.get("v3").attachments).toEqual([]);
        await call("attach", { name: "b.txt", type: "text/plain", data: btoa("hi"), draft: views.get("v3").draft });
        expect(views.get("v3").attachments.map((a: any) => a.name)).toEqual(["b.txt"]);
        // Typed for a machine a new session was on before: that one's, and it isn't sent on this one.
        expect((await call("submit", { text: "for the other", ask: "", draft: "home@Elsewhere" }))?.v).toEqual({ how: "kept" });
        expect(views.get("v3").text).toBe("half a thought");
        // A long paste is a file while there's room for one, and else stays text.
        const long = "x".repeat(20_000);
        expect((await call("pasted", { text: long }))?.v).toBe(true);
        for (let i = 0; i < 30; i++) await call("attach", { name: `${i}.txt`, type: "text/plain", data: btoa("hi"), draft: views.get("v3").draft });
        const had = views.get("v3").attachments.length;
        expect((await call("pasted", { text: long }))?.v).toBe(false);
        expect(views.get("v3").attachments.length).toBe(had);
        // Put over what was written since, not in its place.
        await call("giveBack", { text: "the question" });
        expect(views.get("v3").text).toBe("the question\nhalf a thought");
    });

    test("reviewing speech is local and only the same, unchanged draft can accept it", async () => {
        const before = views.get("v3");
        const askedBefore = asked.length;
        const req = { draft: before.draft, text: before.text, speech: "note\n".repeat(500), start: 0, end: 3 };
        const languages = (await call("speechMacLanguages"))?.v;
        expect(languages).toContain("es");
        expect(languages).toContain("wo");
        const rules = (await call("speechRules", { rules: [{ heard: "Kay", write: "K" }] }))?.v;
        const hint = { spoken: "For Kay", edited: "For Kaye" };
        expect((await call("speechSuggestion", hint))?.v).toEqual({ heard: "Kay", write: "Kaye" });
        const zh = { spoken: "我们在上海开会", edited: "我们在北京开会" };
        const name = (await call("speechSuggestion", zh))?.v;
        expect(name).toEqual({ heard: "上海", write: "北京" });
        const change = { before: "明天", recent: [], part: { text: zh.spoken, language: "zh" }, rules: [name] };
        expect((await call("speechPatch", change))?.v?.add).toBe(zh.edited);
        const part = { language: "en", text: "Kay" };
        const preview = (await call("speechPatch", { before: "for", recent: [], part, rules }))?.v;
        expect(preview).toEqual({ erase: "", add: " K", recent: [" K"] });
        const review = { before: "for K", recent: preview.recent, part: { ...part, text: "Kay and me", replaces: 1 }, rules };
        expect((await call("speechPatch", review))?.v).toEqual({ erase: " K", add: " K and me", recent: [] });
        expect((await call("speechPatch", { ...review, recent: [] }))?.v).toEqual({ skipped: true });
        const proposal = (await call("insertSpeech", req))?.v;
        expect(proposal).toEqual({ text: req.speech + before.text.slice(3), cursor: req.speech.length });
        expect((await call("insertSpeech", { ...req, draft: "elsewhere" }))?.v?.text).toBeUndefined();
        expect((await call("insertSpeech", { ...req, text: "another edit" }))?.v?.text).toBeUndefined();
        expect(views.get("v3")).toEqual(before);
        expect(asked.length).toBe(askedBefore);
    });

    test("what's written for a machine that hasn't answered is that machine's", async () => {
        const box = () => views.get("v3");
        const had = box().draft;
        void call("homeOn", { machine: "Mac" });
        await settle();
        expect(box().draft).toBe("home@Mac");
        await call("typed", { text: "for the Mac @pri", ask: "", draft: "home@Mac" });
        // Not sent, and no other machine is asked what it's got.
        expect((await call("submit", { text: "for the Mac @pri", ask: "", draft: "home@Mac" }))?.v).toEqual({ how: "kept" });
        runInContext(`phone.open("offers", "completions", JSON.stringify({ draft: "home@Mac" }))`, ctx);
        await call("complete:offers", { text: "for the Mac @pri", cursor: 16, rev: 1 });
        expect(views.get("offers").picks).toEqual([]);
        runInContext('phone.close("offers")', ctx);
        // Another one picked meanwhile has its own, and the first keeps what was written for it.
        void call("homeOn", { machine: "Box" });
        await settle();
        expect([box().draft, box().text]).toEqual(["home@Box", ""]);
        void call("homeOn", { machine: "Mac" });
        await settle();
        expect(box().text).toBe("for the Mac @pri");
        expect(had).not.toBe("home@Mac");
    });

    test("a new session is for the machine it was meant for, and one picked meanwhile wins", async () => {
        const over = (id: number) => done.has(id);
        void call("start.on", { on: "Gone" });
        const first = calls;
        await settle();
        // None is there yet, so it's nowhere: it waits, and a pick ends that.
        expect(over(first)).toBe(false);
        void call("homeOn", { machine: "Box" });
        await settle();
        expect(views.get("v3").draft).toBe("home@Box");
        expect(kept.get("phone.on")).toBe("Box");
        // One it was waited for on is removed: what was written for it isn't lost.
        const { key } = (await call("pair", { url: "attic" }))!.v;
        void call("start.on", { on: key });
        await settle();
        const box = () => views.get("v3");
        expect(box().draft).toBe(`home@${key}`);
        await call("typed", { text: "for the attic", ask: "", draft: `home@${key}` });
        await call("machine.remove", { key });
        await settle();
        expect(box().draft).not.toBe(`home@${key}`);
        expect(box().text).toBe("for the attic");
    });

    test("reads UTF-8 as a browser does", () => {
        const samples = [[0x68, 0x69], [0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80], [0xef, 0xbb, 0xbf, 0x41], [0xc0, 0x80], [0xe0, 0x80, 0x80], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xe2, 0x82], [0xf0, 0x9f, 0x41], [0xff, 0x41, 0x80]];
        expect(runInContext("String(TextDecoder)", ctx)).not.toContain("native code");
        for (const b of samples) expect(runInContext(`new TextDecoder().decode(new Uint8Array(${JSON.stringify(b)}))`, ctx)).toBe(new TextDecoder().decode(new Uint8Array(b)));
        expect(() => runInContext(`new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array([0xff]))`, ctx)).toThrow();
    });
});

test("a reply's lines stay lines, and a file's flow on", async () => {
    const { markdown } = await import("../mobile/core/src/md");
    expect(markdown("One\nTwo")).toEqual([{ k: "p", r: [{ t: "One\nTwo" }] }]);
    expect(markdown("One\nTwo", { flow: true })).toEqual([{ k: "p", r: [{ t: "One Two" }] }]);
    // Meant: two spaces at the end.
    expect(markdown("One  \nTwo", { flow: true })[0]).toMatchObject({ r: [{ t: "One" }, { t: "\n" }, { t: "Two" }] });
});

test("what a link stands for is its own text's", async () => {
    const { markdown } = await import("../mobile/core/src/md");
    const to = (url: string) => JSON.stringify(markdown(`[Guide][docs]\n\n[docs]: ${url}`));
    expect(to("https://one.example.com")).toContain("one.example.com");
    expect(to("https://two.example.com")).toContain("two.example.com");
    // Said inside a quote or a list, it still holds for the whole text.
    const quoted = (url: string) => JSON.stringify(markdown(`[Guide][docs]\n\n> [docs]: ${url}`));
    expect(quoted("https://three.example.com")).toContain("three.example.com");
    expect(quoted("https://four.example.com")).toContain("four.example.com");
    // Several in a row, the address on the next line.
    const row = (url: string) => JSON.stringify(markdown(`[Guide][docs]\n\n[a]: https://a.example\n[docs]:\n  ${url}`));
    expect(row("https://five.example.com")).toContain("five.example.com");
    expect(row("https://six.example.com")).toContain("six.example.com");
});

test("a coloured line is said as lengths and kinds", async () => {
    const { runs } = await import("../mobile/core/src/paint");
    expect(runs(`<span class="sk-keyword">const</span> a <span class="sk-string">"&lt;b&gt;"</span>`)).toEqual([5, 1, 3, 0, 5, 2]);
    expect(runs("a &amp;&amp; b")).toEqual([6, 0]);
    expect(runs("")).toEqual([]);
});

test("a code's squares are the ones another reader read", () => {
    // Each read back with Apple's Vision when it was written: another picture of the same text may be right too, but look.
    const text = (n: number) => Array.from({ length: n }, (_, i) => "abcdefghijklmnopqrstuvwxyz0123456789:/?&=%.-"[(i * 7 + n) % 44]).join("");
    const print = (n: number) => { const q = qrCode(text(n)); return `${q.length} ${Bun.hash(q.map((r) => r.map(Number).join("")).join("\n")).toString(36)}`; };
    expect(Object.fromEntries([1, 27, 122, 213, 331, 666].map((n) => [n, print(n)]))).toEqual({ 1: "21 2cijzt07y27xi", 27: "29 17424yl2ahxma", 122: "45 1gxn417bkf1y2", 213: "57 ouj8494o0kcv", 331: "69 1ee0kh2wke76m", 666: "97 1885n51xz69lq" });
});
