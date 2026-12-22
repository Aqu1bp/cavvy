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
            done: () => {},
            ask: (_: number, op: string, json: string) => asked.push({ op, params: JSON.parse(json) }),
        };
        const mac = { key: "Mac", name: "Mac", id: "a".repeat(64), platform: "darwin" };
        ctx = createContext({ ...none, native, boot: { storage: { "phone.machines": JSON.stringify([mac]) }, name: "Phone", locale: "en-US" } });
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

    test("reads UTF-8 as a browser does", () => {
        const samples = [[0x68, 0x69], [0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80], [0xef, 0xbb, 0xbf, 0x41], [0xc0, 0x80], [0xe0, 0x80, 0x80], [0xed, 0xa0, 0x80], [0xf4, 0x90, 0x80, 0x80], [0xe2, 0x82], [0xf0, 0x9f, 0x41], [0xff, 0x41, 0x80]];
        expect(runInContext("String(TextDecoder)", ctx)).not.toContain("native code");
        for (const b of samples) expect(runInContext(`new TextDecoder().decode(new Uint8Array(${JSON.stringify(b)}))`, ctx)).toBe(new TextDecoder().decode(new Uint8Array(b)));
        expect(() => runInContext(`new TextDecoder("utf-8", { fatal: true }).decode(new Uint8Array([0xff]))`, ctx)).toThrow();
    });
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
