// The phone's core as the phone runs it (mobile/core, in a realm of its own), on a real server it's let in to.
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createContext, runInContext } from "vm";
import { isolate } from "./isolate";
import { buildCore } from "../../mobile/core/build";

const enc = new TextEncoder(), dec = new TextDecoder();

export async function until<T>(f: () => T): Promise<NonNullable<T>> {
    for (let i = 0; i < 500; i++) {
        const v = f();
        if (v) return v;
        await Bun.sleep(10);
    }
    throw new Error(`never: ${f}`);
}

/** A machine with one session, whose project has a picture (shot.png). */
export async function startMachine() {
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
    const s = await startServer({ phones: { local: true }, listModels: async () => [] });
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
    const cwd = join(dir, "project");
    mkdirSync(cwd);
    copyFileSync(join(import.meta.dir, "..", "..", "design", "logo", "preview.png"), join(cwd, "shot.png"));
    const window = { subs: new Set<string>(), send() {} };
    const handle = (method: string, p: object) => s.engine.handle(window as never, method as never, p as never) as Promise<any>;
    const session = ((await handle("session.create", { cwd })) as { state: { id: string } }).state.id;
    await handle("session.send", { id: session, text: "Hello" });
    return {
        dir, cwd, session, handle, id: card.id, port: s.port, token, script: readFileSync((await buildCore({ outdir: dir })).path, "utf8"),
        limitsReported: s.engine.limitsReported.bind(s.engine),
        async stop() {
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
export function startPhone(m: Awaited<ReturnType<typeof startMachine>>, o: { storage?: Record<string, string>; kept?: Map<string, string>; away?: boolean; ports?: Record<string, number> } = {}) {
    /** Its sockets, by the core's number: which connection each is, and what came on it. */
    const sockets = new Map<number, { ws: WebSocket; lane: boolean; events: number; answers: string[]; asked: Map<number, string> }>();
    const storage: Record<string, string> = o.storage ?? { "phone.machines": JSON.stringify([{ key: "Mac", name: "Mac", id: m.id, platform: "darwin" }]) };
    const kept = o.kept ?? new Map<string, string>();
    const views = new Map<string, any>();
    const calls = new Map<number, { yes: (v: any) => void; no: (e: Error) => void }>();
    let n = 0, over = false;
    const tell = (method: string, ...args: unknown[]) => over || runInContext(`phone.${method}(${args.map((a) => JSON.stringify(a)).join(",")})`, ctx);
    const phone = {
        sockets, views, storage, kept, away: o.away ?? false, removed: false, /** Hears nothing that comes. */ deaf: false, tell,
        lanes: () => [...sockets.values()].filter((x) => x.lane),
        run: (name: string, p: object) => new Promise<any>((yes, no) => (calls.set(++n, { yes, no }), tell("call", n, name, JSON.stringify(p)))),
        drop() { for (const x of sockets.values()) x.ws.close(); },
        /** The app is ended: nothing of it runs any more. */
        end() { over = true; phone.drop(); },
    };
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
            ws.onmessage = (x) => {
                if (phone.deaf) return;
                const v = JSON.parse(String(x.data));
                if (v.event) at.events++;
                else at.answers.push(at.asked.get(v.id)!);
                tell("socket", id, "message", String(x.data));
            };
        },
        wsSend(id: number, t: string) {
            const v = JSON.parse(t);
            sockets.get(id)?.asked.set(v.id, v.method);
            sockets.get(id)?.ws.send(t);
        },
        wsClose: (id: number, code: number) => sockets.get(id)?.ws.close(code),
        store: (k: string, v: string | null) => { if (v === null) delete storage[k]; else storage[k] = v; },
        random: (k: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(k))).toString("hex"),
        emit: (v: string, json: string) => views.set(v, JSON.parse(json)),
        done(id: number, ok: boolean, json: string) {
            const v = JSON.parse(json ?? "null");
            if (ok) calls.get(id)?.yes(v);
            else calls.get(id)?.no(Object.assign(new Error(v.message), { code: v.code }));
        },
        ask(id: number, op: string, params: string) {
            const p = JSON.parse(params) as { id: string; in: string; name?: string; names?: string[]; text: string };
            const answer = (ok: boolean, v: unknown) => setTimeout(() => tell("answer", id, ok, JSON.stringify(v)), 0);
            if (op === "connect" || op === "lane") answer(!phone.away, phone.away ? { message: "no", code: phone.removed ? "removed" : "away" } : { port: o.ports?.[p.id] ?? m.port, token: m.token });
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
    const ctx = createContext({ native, boot: { storage: { ...storage }, name: "Phone", locale: "en-US" } });
    runInContext(m.script, ctx);
    tell("start");
    tell("open", "list", "sessions", "{}");
    return phone;
}
