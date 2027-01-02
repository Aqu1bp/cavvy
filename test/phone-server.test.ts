// A phone on a real server: the sign-in the link gives it opens the window's socket there, and only while it's let in.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { introduce, forget, owed, settle, type ServerAsk } from "../src/link/introduce";
import { LINK_ALPN } from "../src/link/link";
import { loadIroh, type BiStream } from "../src/link/native";
import { removeServer, saveServer } from "../src/servers/store";
import { startServer, type RunningServer } from "../src/server/server";

const enc = new TextEncoder();
const dec = new TextDecoder();
let home: string;
let before: string | undefined;
const cleanup: (() => unknown)[] = [];
beforeEach(() => {
    before = process.env.CAVVY_HOME;
    process.env.CAVVY_HOME = home = mkdtempSync(join(tmpdir(), "cavvy-phone-"));
});
afterEach(async () => {
    for (const f of cleanup.splice(0).reverse()) await f();
    if (before === undefined) delete process.env.CAVVY_HOME;
    else process.env.CAVVY_HOME = before;
    rmSync(home, { recursive: true, force: true });
});

async function server(): Promise<RunningServer> {
    const s = await startServer({ phones: { local: true }, listModels: async () => [] });
    cleanup.push(() => s.stop());
    return s;
}
async function connected(s: RunningServer) {
    const iroh = loadIroh();
    const b = iroh.Endpoint.builder();
    iroh.presetN0DisableRelay(b);
    b.bindAddr("127.0.0.1:0");
    const ep = await b.bind();
    cleanup.push(() => ep.close());
    const id = ep.id().toString();
    const link = s.engine.phones!;
    const card = await link.allow({ id, name: "Ada's iPhone" });
    const c = await ep.connect(new iroh.EndpointAddr(iroh.EndpointId.fromString(card.id), null, await link.direct()), enc.encode(LINK_ALPN));
    const read = async (t: BiStream) => {
        let out = "";
        for (;;) {
            const d = await t.recv.read(65536);
            if (!d.length) return out;
            out += dec.decode(d);
        }
    };
    const hi = await c.openBi();
    await hi.send.writeAll(enc.encode('{"open":"hello"}\n'));
    await hi.send.finish();
    return { id, c, token: (JSON.parse(await read(hi)) as { token: string }).token };
}

/** The socket as the phone opens it: from a port of its own on its loopback, with the sign-in. */
function socket(s: RunningServer, token: string, headers: Record<string, string> = { Host: "127.0.0.1:50999" }, path = "/ws") {
    return new Promise<{ ws?: WebSocket; closed: Promise<number> }>((done) => {
        const ws = new WebSocket(`ws://127.0.0.1:${s.port}${path}`, { protocols: ["cavvy.v1", `auth.${token}`], headers } as never);
        const closed = new Promise<number>((r) => (ws.onclose = (e) => (r(e.code), done({ closed }))));
        ws.onopen = () => done({ ws, closed });
    });
}
const call = (ws: WebSocket, method: string, params: unknown) =>
    new Promise<any>((r) => {
        ws.addEventListener("message", (m) => {
            const v = JSON.parse(String(m.data));
            if (v.id === 1) r(v);
        });
        ws.send(JSON.stringify({ id: 1, method, params }));
    });

test("a phone's sign-in opens the server's socket from its own loopback, and a page can't use the way in", async () => {
    const s = await server();
    const { token, id } = await connected(s);
    const { ws, closed } = await socket(s, token);
    expect((await call(ws!, "hello", { client: "phone" })).result).toMatchObject({ protocol: 1, far: true });
    for (const on of [true, false]) {
        const reply = await call(ws!, "servers.setSshRelay", { name: "box", on });
        expect(reply.error?.code).toBe("unsupported");
    }
    // The same name without a sign-in, a wrong one, or a page's: refused as before.
    expect((await socket(s, "0".repeat(64))).ws).toBeUndefined();
    expect((await socket(s, token, { Host: "evil.example:80" })).ws).toBeUndefined();
    expect((await socket(s, token, { Host: "127.0.0.1:50999", Origin: "https://evil.example" })).ws).toBeUndefined();
    expect((await fetch(`http://127.0.0.1:${s.port}/`, { headers: { Host: "127.0.0.1:50999" } })).status).toBe(403);
    // The desktop app's own socket isn't a phone's.
    expect((await socket(s, token, undefined, "/browser-host")).ws).toBeUndefined();

    s.engine.phones!.remove(id);
    expect(await closed).toBe(4001);
    expect((await socket(s, token)).ws).toBeUndefined();
});

test("a list asked in the socket's address comes with it, once, and nothing else can be asked there", async () => {
    const s = await server();
    const { token } = await connected(s);
    const heard = async (first: string, sent: string[]) => {
        const got: number[] = [];
        const ws = new WebSocket(`ws://127.0.0.1:${s.port}/ws?first=${encodeURIComponent(first)}`, { protocols: ["cavvy.v1", `auth.${token}`], headers: { Host: "127.0.0.1:50999" } } as never);
        ws.onmessage = (m) => { const v = JSON.parse(String(m.data)); if (v.id !== undefined) got.push(v.id); };
        await new Promise((r) => (ws.onopen = r));
        for (const x of sent) ws.send(x);
        for (let i = 0; i < 100 && !got.includes(9); i++) await Bun.sleep(20);
        ws.close();
        return got.sort();
    };
    const list = JSON.stringify({ id: 1, method: "sessions.lists", params: { limit: 5 } });
    const last = JSON.stringify({ id: 9, method: "hello", params: { client: "phone" } });
    // Asked again as it opens, for a Cavvy that doesn't read the address: answered once. Asked later, it's answered.
    expect(await heard(list, [list, last])).toEqual([1, 9]);
    expect(await heard(list, [list, list, last])).toEqual([1, 1, 9]);
    expect(await heard(list, [last])).toEqual([1, 9]);
    const other = JSON.stringify({ id: 1, method: "settings.get", params: {} });
    expect(await heard(other, [last])).toEqual([9]);
    expect(await heard(other, [other, last])).toEqual([1, 9]);
    expect(await heard("not json", [last])).toEqual([9]);
});

test("Cavvy's own token still opens it, from its own address only", async () => {
    const s = await server();
    expect((await socket(s, s.token, {})).ws).toBeDefined();
    expect((await socket(s, s.token)).ws).toBeUndefined();
});

test("the phones, and changes to them, over the socket", async () => {
    const s = await server();
    const { ws } = await socket(s, s.token, {});
    const told: any[] = [];
    ws!.addEventListener("message", (m) => {
        const v = JSON.parse(String(m.data));
        if (v.event?.type === "phones.changed") told.push(v.event.state);
    });
    expect((await call(ws!, "phones.showCode", {})).result.code.url).toStartWith("cavvy://pair?");
    const { id } = await connected(s);
    await Bun.sleep(50);
    expect(told.at(-1).phones).toEqual([expect.objectContaining({ id, name: "Ada's iPhone", connected: true })]);
});

const PHONE = { id: "a".repeat(64), name: "Ada's iPhone", addedAt: 1 };
function fake(answer: (method: string) => unknown) {
    const asked: [string, unknown][] = [];
    const ask: ServerAsk["ask"] = async (method, params) => {
        asked.push([method, params]);
        const a = answer(method);
        if (a instanceof Error) throw a;
        return a;
    };
    return { ask, asked };
}

test("the user's servers let the phone in, under the names they have here", async () => {
    const good = fake(() => ({ id: "b".repeat(64), name: "vps-1234", platform: "linux", brings: true, relay: "https://relay.example.com/" }));
    const old = fake(() => Object.assign(new Error("?"), { code: "unknown_method" }));
    const r = await introduce(PHONE, ["fra", "old", "away"], new Map([["fra", good], ["old", old]]));
    expect(r.machines).toEqual([{ id: "b".repeat(64), name: "fra", platform: "linux", brings: true, relay: "https://relay.example.com/" }]);
    expect(r.names).toEqual(["fra", "old", "away"]);
    expect(r.waiting).toEqual(expect.arrayContaining([{ name: "old", why: "old" }, { name: "away", why: "away" }]));
});

test("a phone removed here is removed on a server that's away once it's back, unless it was paired again", async () => {
    forget(PHONE.id, ["fra", "away"]);
    const up = fake(() => null);
    expect(await settle("fra", up)).toBe(true);
    expect(up.asked).toEqual([["phones.remove", { id: PHONE.id }]]);
    const back = fake(() => null);
    await settle("away", back);
    await settle("away", back);
    expect(back.asked).toEqual([["phones.remove", { id: PHONE.id }]]);

    forget(PHONE.id, ["away"]);
    await introduce(PHONE, ["away"], new Map());
    const later = fake(() => null);
    await settle("away", later);
    expect(later.asked).toEqual([]);
});

test("a server too busy to hear of a removal is told again, whatever it's called", async () => {
    forget(PHONE.id, ["constructor", "fra"]);
    let busy = true;
    const s = fake(() => (busy ? new Error("still busy") : null));
    expect(await settle("constructor", s)).toBe(false);
    busy = false;
    expect(await settle("constructor", s)).toBe(true);
    expect(await settle("constructor", s)).toBe(true);
    expect(s.asked.length).toBe(2);
    expect(await settle("valueof", s)).toBe(true);
});

test("a server the phone was removed on isn't waited for", async () => {
    const s = fake(() => Object.assign(new Error("?"), { code: "removed" }));
    expect(await introduce(PHONE, ["fra"], new Map([["fra", s]]))).toEqual({ machines: [], names: ["fra"], waiting: [] });
    expect(s.asked).toEqual([["phones.allow", { id: PHONE.id, name: PHONE.name, pairedAt: PHONE.addedAt }]]);
});

test("a phone removed while its introduction waits for the servers isn't let in on them", async () => {
    saveServer({ name: "fra", destination: "me@example.com" } as never);
    const s = await server();
    const { id } = await connected(s);
    const fra = fake(() => ({ id: "b".repeat(64), name: "x", platform: "linux" }));
    let reached!: () => void;
    (s.engine as any).servers = async () => ({ watchAll() {}, reached: () => new Promise<void>((r) => (reached = r)), connectedServers: () => new Map([["fra", fra]]) });
    const answer = s.engine.introducePhone(s.engine.phones!.phone(id)!);
    while (!reached) await Bun.sleep(5);
    await (s.engine as any).removePhone(id);
    reached();
    expect((await answer).machines).toEqual([]);
    expect(fra.asked.filter(([m]) => m === "phones.allow")).toEqual([]);
    expect(JSON.parse(readFileSync(join(home, "server", "link", "removals.json"), "utf-8"))).toEqual({ "me@example.com": { [id]: expect.any(String) } });
});

test("a removal that couldn't be made here isn't told to the servers", async () => {
    saveServer({ name: "fra", destination: "me@example.com" } as never);
    const s = await server();
    const { id } = await connected(s);
    (s.engine.phones as any).owning = () => { throw new Error("Another Cavvy open"); };
    await expect((s.engine as any).removePhone(id)).rejects.toThrow("Another Cavvy open");
    expect(existsSync(join(home, "server", "link", "removals.json"))).toBe(false);
});

test("a phone paired and removed again while a server is hearing of the first removal is removed there again", async () => {
    forget(PHONE.id, ["fra"]);
    let answer!: () => void;
    const asked: string[] = [];
    const fra: ServerAsk = { ask: (m) => (asked.push(m), asked.length === 1 ? new Promise((r) => (answer = () => r(null))) : Promise.resolve({ id: "b".repeat(64), name: "x", platform: "linux" })) };
    const settling = settle("fra", fra);
    await introduce(PHONE, ["fra"], new Map([["fra", fra]]));
    forget(PHONE.id, ["fra"]);
    answer();
    expect(await settling).toBe(true);
    expect(asked).toEqual(["phones.remove", "phones.allow", "phones.remove"]);
});

test("removals still to be told aren't lost when they can't be read", () => {
    forget(PHONE.id, ["fra"]);
    const file = join(home, "server", "link", "removals.json");
    writeFileSync(file, "{ half");
    expect(() => forget("c".repeat(64), ["fra"])).toThrow("can't be read");
    expect(readFileSync(file, "utf-8")).toBe("{ half");
});

test("a server put back to a Cavvy from before phones still hears of a removal once it knows them again", async () => {
    forget(PHONE.id, ["fra"]);
    const old = fake(() => Object.assign(new Error("?"), { code: "unknown_method" }));
    expect(await settle("fra", old)).toBe(true);
    const again = fake(() => null);
    expect(await settle("fra", again)).toBe(true);
    expect(again.asked).toEqual([["phones.remove", { id: PHONE.id }]]);
    expect(owed("fra")).toBe(false);
});

test("a removal waits for the server it's for, not another given its name since", async () => {
    saveServer({ name: "box", destination: "me@old.example.com" } as never);
    const s = await server();
    const { id } = await connected(s);
    let up = new Map<string, ServerAsk>();
    (s.engine as any).servers = async () => ({ watchAll() {}, connectedServers: () => up });
    (s.engine as any).serverLinks = { connectedServers: () => up, stopAll: async () => {}, stopWatching() {} };
    await (s.engine as any).removePhone(id);
    removeServer("box");
    saveServer({ name: "box", destination: "me@new.example.com" } as never);
    const other = fake(() => null);
    up = new Map([["box", other]]);
    await (s.engine as any).phonesSettle("box");
    expect(other.asked).toEqual([]);
    removeServer("box");
    saveServer({ name: "again", destination: "me@old.example.com" } as never);
    const first = fake(() => null);
    up = new Map([["again", first]]);
    await (s.engine as any).phonesSettle("again");
    expect(first.asked).toEqual([["phones.remove", { id }]]);
});

test("a removal for a server on a port isn't taken for one whose address ends like it", async () => {
    saveServer({ name: "one", destination: "2001:db8::1", port: 2222 } as never);
    const s = await server();
    const { id } = await connected(s);
    let up = new Map<string, ServerAsk>();
    (s.engine as any).servers = async () => ({ watchAll() {}, connectedServers: () => up });
    (s.engine as any).serverLinks = { connectedServers: () => up, stopAll: async () => {}, stopWatching() {} };
    await (s.engine as any).removePhone(id);
    saveServer({ name: "two", destination: "2001:db8::1:2222" } as never);
    const one = fake(() => null), two = fake(() => null);
    up = new Map([["one", one], ["two", two]]);
    await (s.engine as any).phonesSettle("two");
    await (s.engine as any).phonesSettle("one");
    expect(two.asked).toEqual([]);
    expect(one.asked).toEqual([["phones.remove", { id }]]);
});

test("a server added or removed in a window is told to the phones, and to no window", async () => {
    const s = await server();
    const heard: string[] = [];
    const client = (name: string, far?: boolean) => ({ subs: new Set<string>(), send: (e: { type: string; count?: number }) => e.type === "servers.changed" && heard.push(`${name} ${e.count}`), ...(far ? { far } : {}) });
    const window = client("window"), phone = client("phone", true);
    for (const c of [window, phone]) (s.engine as any).clients.add(c);
    (s.engine as any).servers = async () => ({ add: async (d: object) => saveServer(d as never), remove: async (n: string) => removeServer(n) });
    await s.engine.handle(window as never, "servers.add", { name: "box", destination: "me@example.com" });
    for (let i = 0; i < 100 && heard.length < 1; i++) await Bun.sleep(10);
    await s.engine.handle(window as never, "servers.remove", { name: "box" });
    for (let i = 0; i < 100 && heard.length < 2; i++) await Bun.sleep(10);
    expect(heard).toEqual(["phone 1", "phone 0"]);
});

test("a code goes with the window that showed it, not with another", async () => {
    const s = await server();
    const { ws } = await socket(s, s.token, {});
    const { ws: other } = await socket(s, s.token, {});
    await call(ws!, "phones.showCode", {});
    other!.close();
    await Bun.sleep(50);
    expect(s.engine.phones!.state().code).toBeDefined();
    // Another window's Phone page is left: this one's code stays.
    const { ws: third } = await socket(s, s.token, {});
    await call(third!, "phones.hideCode", {});
    expect(s.engine.phones!.state().code).toBeDefined();
    third!.close();
    ws!.close();
    for (let i = 0; i < 100 && s.engine.phones!.state().code; i++) await Bun.sleep(10);
    expect(s.engine.phones!.state().code).toBeUndefined();

    // Closed while the code is being made.
    const { ws: hasty, closed } = await socket(s, s.token, {});
    const link = s.engine.phones!, make = link.showCode.bind(link);
    let go!: () => void, made!: Promise<unknown>;
    link.showCode = () => (made = new Promise<void>((r) => (go = r)).then(make)) as never;
    hasty!.send(JSON.stringify({ id: 1, method: "phones.showCode", params: {} }));
    while (!go) await Bun.sleep(5);
    hasty!.close();
    await closed;
    await Bun.sleep(50);
    go();
    await made;
    await Bun.sleep(20);
    expect(link.state().code).toBeUndefined();
});
