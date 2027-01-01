// The phone's core as the phone runs it (mobile/core, in a realm of its own), on a real server it's let in to.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createContext, runInContext, type Context } from "vm";
import type { ModelInfo } from "../../src/providers/types";
import type { SessionLists } from "../../src/server/protocol";
import { isolate } from "./isolate";
import { buildCore } from "../../mobile/core/build";

const enc = new TextEncoder(), dec = new TextDecoder();

export async function until<T>(f: () => T, ms = 5000): Promise<NonNullable<T>> {
    for (let i = 0; i < ms; i += 10) {
        const v = f();
        if (v) return v;
        await Bun.sleep(10);
    }
    throw new Error(`never: ${f}`);
}

/** A machine with one live session, whose project has a picture (shot.png). */
export async function startMachine(history?: { older: number; archived: number; conversations?: string[][]; titles?: string[] }, { keepOpen = false, staticDir, models, project }: { keepOpen?: boolean; staticDir?: string; models?: () => ModelInfo[]; project?: (cwd: string) => void } = {}) {
    const iso = isolate();
    const { startServer } = await import("../../src/server/server");
    const { loadIroh } = await import("../../src/link/native");
    const { LINK_ALPN } = await import("../../src/link/link");
    const { startMockLlm } = await import("../../scripts/mock-llm");
    const mock = startMockLlm({ delayMs: 0 });
    mkdirSync(iso.home, { recursive: true });
    writeFileSync(join(iso.home, "providers.json"), JSON.stringify({ custom: [{ id: "mock", name: "Mock", baseUrl: mock.url, requiresKey: false }] }));
    writeFileSync(join(iso.home, "settings.json"), JSON.stringify({ model: "mock:mock-opus", smallModel: "mock:mock-haiku" }));
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "cavvy-phone-core-")));
    const cwd = join(dir, "project");
    mkdirSync(cwd);
    project?.(cwd);
    const older: string[] = [], archived: string[] = [];
    if (history) {
        const { Session } = await import("../../src/agent/session");
        const { APP_VERSION } = await import("../../src/config/paths");
        for (let i = 0; i < history.older + history.archived; i++) {
            // Hundreds in the same second. Keep the random suffix for compression,
            // but never let two fixtures share a file.
            const id = `history-${i}-${crypto.randomUUID().slice(0, 6)}`;
            const session = new Session({ id, cwd, createdAt: Date.now(), version: APP_VERSION });
            const title = history.titles?.[i];
            if (title) session.setTitle(title);
            const replies = history.conversations?.[i];
            if (replies) {
                for (const [n, text] of replies.entries()) {
                    session.push({ role: "user", content: [{ type: "text", text: `Explain section ${n}` }] });
                    session.push({ role: "assistant", content: [{ type: "text", text }], provider: "mock", model: "mock-opus", stopReason: "end_turn" });
                }
            } else session.push({ role: "user", content: [{ type: "text", text: `Review the changes in ${crypto.randomUUID()}` }] });
            (i < history.older ? older : archived).push(session.meta.id);
            session.release();
        }
        writeFileSync(join(iso.home, "gui.json"), JSON.stringify({ archived }));
    }
    const { getProvider } = await import("../../src/providers/registry");
    const s = await startServer({ staticDir, phones: { local: true }, listModels: async () => models ? [{ provider: getProvider("mock")!, status: "ok", models: models() }] : [] });
    // Let in as a phone is, for the sign-in one has.
    const iroh = loadIroh();
    const b = iroh.Endpoint.builder();
    iroh.presetN0DisableRelay(b);
    b.bindAddr("127.0.0.1:0");
    const ep = await b.bind();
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
    copyFileSync(join(import.meta.dir, "..", "..", "design", "logo", "preview.png"), join(cwd, "shot.png"));
    const window = { subs: new Set<string>(), send() {} };
    // For a turn sent from a second window while the phone is away, the server
    // needs to know that window still has the conversation open.
    if (keepOpen) s.engine.clients.add(window);
    const handle = (method: string, p: object) => s.engine.handle(window, method as never, p as never) as Promise<any>;
    const session = ((await handle("session.create", { cwd })) as { state: { id: string } }).state.id;
    await handle("session.send", { id: session, text: "Hello" });
    return {
        dir, cwd, session, older, archived, handle, engine: s.engine, loginUrl: s.loginUrl, id: card.id, port: s.port, token, script: readFileSync((await buildCore({ outdir: dir })).path, "utf8"),
        async stop() {
            if (keepOpen) s.engine.dropClient(window);
            // (Held until now: the sign-in is good for as long as its connection is there.)
            c.close(0n, enc.encode("bye"));
            await ep.close();
            await s.stop();
            rmSync(dir, { recursive: true, force: true });
            mock.stop();
            iso.cleanup();
        },
    };
}

/** The app, started on what it had kept (`storage`, `kept`: its files). `away`: the machine can't be reached. */
export function startPhone(m: Awaited<ReturnType<typeof startMachine>>, o: { storage?: Record<string, string>; kept?: Map<string, string>; away?: boolean; legacy?: boolean; waitingFor?: string; background?: boolean } = {}) {
    /** Its sockets, by the core's number: which connection each is, and what came on it. */
    const sockets = new Map<number, { ws: WebSocket; watch: boolean; lane: boolean; silent: boolean; pings: number; pongs: number; events: number; answers: string[]; asked: Map<number, string>; opens: string[] }>();
    const storage: Record<string, string> = o.storage ?? { "phone.machines": JSON.stringify([{ key: "Mac", name: "Mac", id: m.id, platform: "darwin" }]) };
    const kept = o.kept ?? new Map<string, string>();
    const views = new Map<string, any>();
    const lists: SessionLists[] = [];
    /** In wire order. Count the first list only once, with its upgrade. */
    const requests: string[] = [];
    const calls = new Map<number, { yes: (v: any) => void; no: (e: Error) => void }>();
    // Match Engine.swift. Even an unref'd timeout keeps its callback (and
    // therefore this phone's VM) alive until the deadline or cancellation.
    const timers = new Map<number, ReturnType<typeof setTimeout>>();
    function clearTimer(id: number) {
        const timer = timers.get(id);
        if (timer) clearTimeout(timer);
        timers.delete(id);
    }
    let n = 0;
    let ctx: Context | undefined;
    const tell = (method: string, ...args: unknown[]) => !ctx || runInContext(`phone.${method}(${args.map((a) => JSON.stringify(a)).join(",")})`, ctx);
    const phone = {
        sockets, views, storage, kept, lists, requests, copied: [] as string[], connects: 0, received: () => ({ list: 0, window: 0 }), away: o.away ?? false, removed: false, /** Hears nothing that comes. */ deaf: false, tell,
        lanes: () => [...sockets.values()].filter((x) => x.lane),
        windowOpen: (ready: () => void) => ready(),
        timers,
        allowTimer: (_ms: number, _id: number) => true,
        /** Time passes only on this phone. Its timers and the server's clock keep running as usual. */
        idle() { if (ctx) runInContext("Date.now = ((now) => () => now() + 20_000)(Date.now)", ctx); },
        run: (name: string, p: object) => new Promise<any>((yes, no) => (calls.set(++n, { yes, no }), tell("call", n, name, JSON.stringify(p)))),
        drop() { for (const x of sockets.values()) x.ws.close(); },
        /** The app is ended: nothing of it runs any more. */
        end() {
            ctx = undefined;
            for (const id of timers.keys()) clearTimer(id);
            phone.drop();
        },
    };
    const native = {
        log: () => {},
        timer(id: number, ms: number) {
            clearTimer(id);
            if (!ctx || !phone.allowTimer(ms, id)) return;
            timers.set(id, setTimeout(() => {
                timers.delete(id);
                tell("fire", id);
            }, ms).unref());
        },
        clearTimer,
        wsOpen(id: number, url: string, protocols: string) {
            const offered = JSON.parse(protocols) as string[];
            if (url.includes("?first=")) requests.push("sessions.lists");
            const ws = new WebSocket(url, o.legacy ? offered.filter((p) => !p.startsWith("resume.")) : offered);
            const at = { ws, watch: url.includes("?first="), lane: url.includes("answers"), silent: false, pings: 0, pongs: 0, events: 0, answers: [] as string[], asked: new Map<number, string>(), opens: [] as string[] };
            sockets.set(id, at);
            const ready = () => { tell("socket", id, "open", ""); };
            ws.onopen = () => at.watch || at.lane ? ready() : phone.windowOpen(ready);
            ws.onclose = (e) => (sockets.delete(id), tell("socket", id, "close", String(e.code)));
            ws.onmessage = (x) => {
                if (phone.deaf || at.silent) return;
                const v = JSON.parse(String(x.data));
                if (at.watch && v.id === 1 && v.result) {
                    if (o.legacy) delete v.result.version;
                    lists.push(v.result);
                }
                if (v.event) at.events++;
                else at.answers.push(at.asked.get(v.id)!);
                tell("socket", id, "message", at.watch && o.legacy ? JSON.stringify(v) : String(x.data));
            };
            ws.addEventListener("pong", () => {
                if (phone.deaf || at.silent) return;
                at.pongs++;
                tell("socket", id, "pong", "");
            });
        },
        wsPing(id: number) {
            const at = sockets.get(id);
            if (!at || at.ws.readyState !== WebSocket.OPEN) return;
            at.pings++;
            at.ws.ping();
        },
        wsSend(id: number, t: string) {
            const v = JSON.parse(t);
            if (v.method === "sessions.lists" && sockets.get(id)?.asked.has(v.id)) requests.push(v.method);
            sockets.get(id)?.asked.set(v.id, v.method);
            if (v.method === "session.open") {
                requests.push(v.method);
                sockets.get(id)?.opens.push(v.params.id);
            }
            sockets.get(id)?.ws.send(t);
        },
        wsClose: (id: number, code: number) => sockets.get(id)?.ws.close(code === 1006 ? undefined : code),
        store: (k: string, v: string | null) => { if (v === null) delete storage[k]; else storage[k] = v; },
        random: (k: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(k))).toString("hex"),
        emit: (v: string, json: string) => views.set(v, JSON.parse(json)),
        done(id: number, ok: boolean, json: string) {
            const v = JSON.parse(json ?? "null");
            if (ok) calls.get(id)?.yes(v);
            else calls.get(id)?.no(Object.assign(new Error(v.message), { code: v.code }));
        },
        ask(id: number, op: string, params: string) {
            if (op === "connect") phone.connects++;
            const p = JSON.parse(params) as { in: string; id?: string; name?: string; names?: string[]; text: string };
            if (op === "connect" && o.waitingFor && p.id === o.waitingFor) return;
            const answer = (ok: boolean, v: unknown) => setTimeout(() => tell("answer", id, ok, JSON.stringify(v)), 0);
            if (op === "connect" || op === "lane") answer(!phone.away, phone.away ? { message: "no", code: phone.removed ? "removed" : "away" } : { port: m.port, token: m.token });
            else if (op === "copy") phone.copied.push(p.text), answer(true, true);
            else if (op === "received") answer(true, phone.received());
            else if (op === "keep") kept.set(`${p.in}/${p.name}`, p.text), answer(true, true);
            else if (op === "kept") answer(true, { text: kept.get(`${p.in}/${p.name}`) ?? null });
            else if (op === "only") {
                for (const k of [...kept.keys()]) if (k.startsWith(`${p.in}/`) && !p.names!.includes(k.slice(p.in.length + 1))) kept.delete(k);
                answer(true, true);
            } else if (op === "forget") {
                for (const k of [...kept.keys()]) if (p.name ? k.endsWith(`/${p.name}`) : k.startsWith(`${p.in}/`)) kept.delete(k);
                answer(true, true);
            } else answer(op !== "machines", { message: "no" });
        },
    };
    ctx = createContext({ native, boot: { storage: { ...storage }, name: "Phone", locale: "en-US", background: o.background } });
    runInContext(m.script, ctx);
    tell("start");
    tell("open", "list", "sessions", "{}");
    return phone;
}
