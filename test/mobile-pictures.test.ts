// A reply's pictures on the phone: its core as the phone runs it, on a real server. They come over a connection of
// their own, as large as they're drawn, and wait for the connection rather than fail with it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createContext, runInContext } from "vm";
import { isolate } from "./helpers/isolate";
import { buildCore } from "../mobile/core/build";
import { markdown } from "../mobile/core/src/md";

const iso = isolate();
const { startServer } = await import("../src/server/server");
const { loadIroh } = await import("../src/link/native");
const { LINK_ALPN } = await import("../src/link/link");
const { startMockLlm } = await import("../scripts/mock-llm");
const mock = startMockLlm({ delayMs: 0 });
mkdirSync(iso.home, { recursive: true });
writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku" }));

const dir = realpathSync(mkdtempSync(join(tmpdir(), "cavvy-pictures-")));
const enc = new TextEncoder(), dec = new TextDecoder();
const cleanup: (() => unknown)[] = [];
afterAll(async () => {
    for (const f of cleanup.splice(0).reverse()) await f();
    rmSync(dir, { recursive: true, force: true });
    mock.stop();
    iso.cleanup();
});

/** The phone's sockets, by the core's number: which connection each is, and what came on it. */
const sockets = new Map<number, { ws: WebSocket; lane: boolean; events: number; answers: string[]; asked: Map<number, string> }>();
const lanes = () => [...sockets.values()].filter((s) => s.lane);
let ctx: ReturnType<typeof createContext>;
let session = "";
/** The machine can't be reached. */
let away = false;
const views = new Map<string, any>();
const calls = new Map<number, { yes: (v: any) => void; no: (e: Error) => void }>();
const tell = (method: string, ...args: unknown[]) => runInContext(`phone.${method}(${args.map((a) => JSON.stringify(a)).join(",")})`, ctx);
let n = 0;
const run = (name: string, p: object) => new Promise<any>((yes, no) => (calls.set(++n, { yes, no }), tell("call", n, name, JSON.stringify(p))));
async function until<T>(f: () => T): Promise<NonNullable<T>> {
    for (let i = 0; i < 500; i++) {
        const v = f();
        if (v) return v;
        await Bun.sleep(10);
    }
    throw new Error(`never: ${f}`);
}

beforeAll(async () => {
    const s = await startServer({ phones: { local: true }, listModels: async () => [] });
    cleanup.push(() => s.stop());
    // Let in as a phone is, for the sign-in one has.
    const iroh = loadIroh();
    const b = iroh.Endpoint.builder();
    iroh.presetN0DisableRelay(b);
    b.bindAddr("127.0.0.1:0");
    const ep = await b.bind();
    cleanup.push(() => ep.close());
    const card = await s.engine.phones!.allow({ id: ep.id().toString(), name: "Phone" });
    const c = await ep.connect(new iroh.EndpointAddr(iroh.EndpointId.fromString(card.id), null, await s.engine.phones!.direct()), enc.encode(LINK_ALPN));
    const hi = await c.openBi();
    await hi.send.writeAll(enc.encode('{"open":"hello"}\n'));
    await hi.send.finish();
    let said = "";
    for (;;) {
        const d = await hi.recv.read(65536);
        if (!d.length) break;
        said += dec.decode(d);
    }
    const { token } = JSON.parse(said) as { token: string };

    const cwd = join(dir, "project");
    mkdirSync(cwd);
    copyFileSync(join(import.meta.dir, "..", "design", "logo", "preview.png"), join(cwd, "shot.png"));
    const window = { subs: new Set<string>(), send() {} };
    session = ((await s.engine.handle(window as never, "session.create", { cwd })) as { state: { id: string } }).state.id;
    await s.engine.handle(window as never, "session.send", { id: session, text: "Hello" });

    const native = {
        log: () => {},
        timer: (id: number, ms: number) => void setTimeout(() => tell("fire", id), ms).unref(),
        clearTimer: () => {},
        wsOpen(id: number, url: string, protocols: string) {
            const ws = new WebSocket(url, JSON.parse(protocols));
            const at = { ws, lane: url.includes("answers"), events: 0, answers: [] as string[], asked: new Map<number, string>() };
            sockets.set(id, at);
            ws.onopen = () => tell("socket", id, "open", "");
            ws.onclose = (e) => (sockets.delete(id), tell("socket", id, "close", String(e.code)));
            ws.onmessage = (m) => {
                const v = JSON.parse(String(m.data));
                if (v.event) at.events++;
                else at.answers.push(at.asked.get(v.id)!);
                tell("socket", id, "message", String(m.data));
            };
        },
        wsSend(id: number, t: string) {
            const v = JSON.parse(t);
            sockets.get(id)?.asked.set(v.id, v.method);
            sockets.get(id)?.ws.send(t);
        },
        wsClose: (id: number, code: number) => sockets.get(id)?.ws.close(code),
        store: () => {},
        random: (k: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(k))).toString("hex"),
        emit: (v: string, json: string) => views.set(v, JSON.parse(json)),
        done(id: number, ok: boolean, json: string) {
            const v = JSON.parse(json ?? "null");
            if (ok) calls.get(id)?.yes(v);
            else calls.get(id)?.no(Object.assign(new Error(v.message), { code: v.code }));
        },
        ask(id: number, op: string) {
            const answer = (ok: boolean, v: unknown) => setTimeout(() => tell("answer", id, ok, JSON.stringify(v)), 0);
            if (op === "connect" || op === "lane") answer(!away, away ? { message: "it may be asleep or offline.", code: "away" } : { port: s.port, token });
            else answer(op !== "machines", { message: "no" });
        },
    };
    const script = readFileSync((await buildCore({ outdir: dir })).path, "utf8");
    ctx = createContext({ native, boot: { storage: { "phone.machines": JSON.stringify([{ key: "Mac", name: "Mac", id: card.id, platform: "darwin" }]) }, name: "Phone", locale: "en-US" } });
    runInContext(script, ctx);
    tell("start");
    tell("open", "list", "sessions", "{}");
    tell("open", "s", "session", JSON.stringify({ id: session }));
    await until(() => views.get("list")?.rows?.some((r: any) => r.id === session));
    void run("activate", { id: session }).catch(() => undefined);
    // Its pictures are drawn once its turns are.
    await until(() => views.get("s")?.turns?.length);
}, 60_000);

const size = async (r: { data: string }) => new Bun.Image(Buffer.from(r.data, "base64")).metadata();

test("a picture comes over a connection of its own, as large as it's drawn; closely, with all of its pixels", async () => {
    const file = readFileSync(join(import.meta.dir, "..", "design", "logo", "preview.png"));
    const whole = await new Bun.Image(file).metadata();
    const drawn = await run("fileImage", { session, path: "shot.png" });
    expect(drawn.copy).toBe(true);
    const d = await size(drawn);
    expect(d.width <= 1200 && d.height <= 960).toBe(true);
    const all = await run("fileImage", { session, path: "shot.png", closely: true, version: drawn.version });
    expect(await size(all)).toMatchObject({ width: whole.width, height: whole.height });
    expect(all.data.length).toBeLessThan(file.length);
    expect(lanes().map((l) => l.answers)).toEqual([["fs.image", "fs.image"]]);
    expect([...sockets.values()].filter((x) => !x.lane).flatMap((x) => x.answers)).not.toContain("fs.image");
});

test("one opened after its file changed isn't another picture under the same name", async () => {
    const project = join(dir, "project");
    copyFileSync(join(project, "shot.png"), join(project, "later.png"));
    const drawn = await run("fileImage", { session, path: "later.png" });
    copyFileSync(join(import.meta.dir, "..", "desktop", "src-tauri", "icons", "128x128.png"), join(project, "later.png"));
    expect(await run("fileImage", { session, path: "later.png", closely: true, version: drawn.version }).catch((e) => e.code)).toBe("changed");
});

test("nothing that happens is told on it a second time", async () => {
    await run("rename", { id: session, title: "Pictures" });
    await until(() => views.get("s")?.title === "Pictures");
    expect(lanes().map((l) => l.events)).toEqual([0]);
});

test("a picture that isn't there says so, and one the connection was in the way of can be asked for once it's back", async () => {
    expect(await run("fileImage", { session, path: "gone.png" }).catch((e) => e.code)).toBe("not_found");
    away = true;
    for (const s of sockets.values()) s.ws.close();
    await until(() => views.get("s")?.conn !== "open");
    expect(await run("fileImage", { session, path: "shot.png" }).catch((e) => e.code)).toBe("disconnected");
    const back = run("backOn", { session });
    expect(await Promise.race([back.then((b) => (b ? "back" : "not yet")), Bun.sleep(50).then(() => "waiting")])).toBe("waiting");
    away = false;
    await back;
    expect((await run("fileImage", { session, path: "shot.png" })).copy).toBe(true);
}, 20_000);

test("every picture in a reply is drawn where it's written", () => {
    const img = (f: string, alt = "") => ({ k: "img", f, alt });
    const p = (t: string) => ({ k: "p", r: [{ t }] });
    // One a line, as models write several: a paragraph of its own to Markdown.
    expect(markdown("![One](shots/one.png)\n![Two](shots/two.png)\n![](a%20b.png)") as unknown[]).toEqual([img("shots/one.png", "One"), img("shots/two.png", "Two"), img("a b.png")]);
    expect(markdown("Before: ![a](a.png) after.") as unknown[]).toEqual([p("Before:"), img("a.png", "a"), p("after.")]);
    expect(markdown("[![a](a.png)](https://example.com)") as unknown[]).toEqual([img("a.png", "a")]);
    expect(markdown("- ![a](file:///tmp/a.png)") as unknown[]).toEqual([{ k: "list", items: [{ md: [img("/tmp/a.png", "a")] }] }]);
    expect(markdown("| Before | After |\n|---|---|\n| ![b](b.png) | now ![a](a.png) |")[0]).toMatchObject({ rows: [[[{ t: "b", p: "b.png" }], [{ t: "now " }, { t: "a", p: "a.png" }]]] });
    expect(markdown("| ![b](b.png) |\n|---|\n| x |")[0]).toMatchObject({ head: [[{ t: "b", p: "b.png" }]] });
    // In bold, among a link's words, in a heading: what's around it stays what it was.
    expect(markdown("**![a](a.png)**") as unknown[]).toEqual([img("a.png", "a")]);
    expect(markdown("[See ![a](a.png) here](https://example.com)") as unknown[]).toEqual([{ k: "p", r: [{ t: "See", a: "https://example.com" }] }, img("a.png", "a"), { k: "p", r: [{ t: "here", a: "https://example.com" }] }]);
    expect(markdown("## Result ![a](a.png)") as unknown[]).toEqual([{ k: "h", n: 2, r: [{ t: "Result" }] }, img("a.png", "a")]);
    expect(markdown("![Progress](100%.png)") as unknown[]).toEqual([img("100%.png", "Progress")]);
    // From the web it isn't loaded: a link to it, in a line too.
    expect(markdown("See ![a chart](https://example.com/a.png)") as unknown[]).toEqual([{ k: "p", r: [{ t: "See " }, { t: "a chart", a: "https://example.com/a.png" }] }]);
});
