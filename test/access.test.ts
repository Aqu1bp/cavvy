import { describe, expect, test } from "bun:test";
import { Access, SUBPROTOCOL, type AccessOptions } from "../src/server/access";

const TOKEN = "a".repeat(64);
const HOST = "127.0.0.1:4000";

function access(o: Partial<AccessOptions> = {}): { access: Access; said: string[] } {
    const said: string[] = [];
    return { access: new Access({ host: "127.0.0.1", port: () => 4000, token: TOKEN, phones: () => undefined, debug: (m) => void said.push(m), ...o }), said };
}

const socket = (protocols: string[], headers: Record<string, string> = {}) => new Request("http://x/ws", { headers: { host: HOST, "sec-websocket-protocol": protocols.join(", "), ...headers } });
const trade = (code: unknown, origin?: string) => new Request("http://x/auth/exchange", { method: "POST", body: JSON.stringify({ code }), headers: { host: HOST, ...(origin ? { origin } : {}) } });
const status = (r: unknown) => (r instanceof Response ? r.status : r);

describe("who may talk to the server", () => {
    test("a page that rebinds its name to this address is refused", () => {
        const { access: a } = access();
        const from = (host: string) => a.refuseHost(new Request("http://x/", { headers: { host } }), undefined)?.status;
        expect([from(HOST), from("localhost:4000"), from("[::1]:4000")]).toEqual([undefined, undefined, undefined]);
        expect([from("evil.example:4000"), from("127.0.0.1:4001")]).toEqual([403, 403]);
    });

    test("a WebSocket needs the token, an origin of ours and a well-formed window key", () => {
        const { access: a, said } = access({ origins: ["http://localhost:5173"] });
        const auth = `auth.${TOKEN}`;
        expect(a.admit(socket([SUBPROTOCOL, auth]), "/ws", undefined)).toEqual({ who: undefined, phone: false, window: undefined, remote: false });
        expect(a.admit(socket([SUBPROTOCOL, auth, `window.${"b".repeat(32)}`], { origin: "http://localhost:5173" }), "/ws", undefined)).toMatchObject({ window: "b".repeat(32) });
        expect(status(a.admit(socket([SUBPROTOCOL, `auth.${"c".repeat(64)}`]), "/ws", undefined))).toBe(401);
        expect(status(a.admit(socket([auth]), "/ws", undefined))).toBe(401);
        expect(status(a.admit(socket([SUBPROTOCOL, auth], { origin: "https://evil.example" }), "/ws", undefined))).toBe(403);
        expect(status(a.admit(socket([SUBPROTOCOL, auth, "window.short"]), "/ws", undefined))).toBe(400);
        // The desktop app's main process sends no origin; a page always does.
        expect(status(a.admit(socket([SUBPROTOCOL, auth], { origin: `http://${HOST}` }), "/browser-host", undefined))).toBe(403);
        expect(said.join("\n")).not.toContain(TOKEN);
        expect(said.join("\n")).not.toContain("c".repeat(64));
    });

    test("with sign-ins there's no one token: a machine's own decides, and it's a window on another machine", () => {
        const { access: a } = access({ signIns: { redeem: () => undefined, check: (t) => (t === "good" ? { machine: "m1", client: "c1" } : undefined) } });
        expect(a.admit(socket([SUBPROTOCOL, "auth.good"]), "/ws", undefined)).toMatchObject({ who: { machine: "m1", client: "c1" }, remote: true });
        expect(status(a.admit(socket([SUBPROTOCOL, `auth.${TOKEN}`]), "/ws", undefined))).toBe(401);
        expect(status(a.admit(socket([SUBPROTOCOL, "auth.good"]), "/browser-host", undefined))).toBe(404);
        // Its tunnel ends on any loopback port, and its pages come from there.
        expect(a.refuseHost(new Request("http://x/", { headers: { host: "localhost:61000" } }), undefined)).toBeUndefined();
    });

    test("a link's code gives the token once, and only to our own page", async () => {
        const { access: a } = access();
        const code = a.code();
        const origin = `http://${HOST}`;
        expect((await a.exchange(trade(code))).status).toBe(403);
        expect((await a.exchange(trade(code, "https://evil.example"))).status).toBe(403);
        expect((await a.exchange(trade("wrong", origin))).status).toBe(401);
        const r = await a.exchange(trade(code, origin));
        expect(await r.json()).toEqual({ token: TOKEN });
        expect(r.headers.get("cache-control")).toBe("no-store");
        expect((await a.exchange(trade(code, origin))).status).toBe(401);
        expect((await a.exchange(new Request("http://x/auth/exchange", { headers: { origin } }))).status).toBe(405);
    });

    test("a phone is known by its sign-in, never when a page sends it", () => {
        const phones = { check: (t: string) => (t === TOKEN ? { machine: "phone-1" } : undefined) } as unknown as ReturnType<AccessOptions["phones"]>;
        const { access: a } = access({ phones: () => phones });
        const from = socket([SUBPROTOCOL, `auth.${TOKEN}`], { host: "localhost:7000" });
        const phone = a.phone(from, "/ws");
        expect(phone).toEqual({ machine: "phone-1" });
        expect(a.refuseHost(from, phone)).toBeUndefined();
        expect(a.phone(socket([SUBPROTOCOL, `auth.${TOKEN}`], { origin: `http://${HOST}` }), "/ws")).toBeUndefined();
        expect(a.phone(from, "/browser-host")).toBeUndefined();
    });
});
