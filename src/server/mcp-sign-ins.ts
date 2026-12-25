// An MCP server's sign-in coming back from the browser: to a port on this machine, or brought over from the machine the browser is on.
import { APP_TITLE } from "../config/paths";
import type { ServerEntry } from "../servers/store";
import { RpcError } from "../util/rpc-error";
import type { EngineClient, EngineOptions } from "./engine";
import type { Machines } from "./machines";

/** What it needs of the engine. */
export interface McpSignInsHost {
    readonly clients: Set<EngineClient>;
    readonly machines: Pick<Machines, "servers">;
    readonly o: Pick<EngineOptions, "away">;
    readonly stopping: boolean;
}

export class McpSignIns {
    constructor(private readonly host: McpSignInsHost) {}

    /** Ports of a server brought here for a window's sign-in card, by server and port: closed with the card, or with the window. */
    private forwards = new Map<string, { opening: Promise<{ close(): void }>; clients: Set<EngineClient> }>();

    /** The ports this machine answers on for MCP sign-ins of sessions on its servers (mcpCallback), each until its sign-in ends or its time is up. */
    private mcpCallbacks = new Map<number, { client: EngineClient; stop(): void }>();

    /** The latest sign-in to ask for each port (mcpCallback), while its server is asked whether it can take the answer. */
    private mcpAsked = new Map<number, object>();

    /**
     * An MCP sign-in on server `name` ends in the browser here, on a port of this machine its link (`url`) names.
     * Nothing of the server's is brought here: this machine answers `/callback` on that port itself, hands what it
     * was sent to the server's Cavvy, and says in its own words how that went. Only the answer to this sign-in (its
     * `state`) is handed on, to this server alone. For a few minutes, on the user's click in a window, and no longer
     * than that window stays.
     */
    async mcpCallback(client: EngineClient, name: string, url: string): Promise<null> {
        if (this.host.o.away) throw new RpcError("Servers are managed from your own machine.", "unsupported");
        let link: URL | undefined, back: URL | undefined;
        try {
            link = new URL(url);
            back = new URL(link.searchParams.get("redirect_uri") ?? "");
        } catch {
            back = undefined;
        }
        const port = Number(back?.port);
        const state = link?.searchParams.get("state");
        if (!back || !state || back.protocol !== "http:" || back.hostname !== "127.0.0.1" || back.pathname !== "/callback" || !Number.isInteger(port) || port < 1024 || port > 65535) throw new RpcError("That sign-in doesn't end on this computer.", "invalid");
        const server = (await this.host.machines.servers()).connectedServers().get(name);
        if (!server) throw new RpcError(`${name} isn't connected right now.`, "failed");
        // A Cavvy there that can't take the answer: said now, not after the user has signed in in the browser.
        // The latest asked for a port is the one that gets it, whichever server answers first.
        const asked = {};
        this.mcpAsked.set(port, asked);
        const able = await server.ask("mcp.callback", { query: "" }, 15_000).then((r) => typeof (r as { status?: unknown } | null)?.status === "number", (e: Error) => (/unknown method/i.test(e.message) ? false : e));
        if (able === false) throw new RpcError(`Cavvy on ${name} is too old to finish this sign-in. Update it: on a new session, the list of machines has an update button next to ${name}.`, "failed");
        if (able !== true) throw new RpcError(`${name} didn't answer. Try again.`, "failed");
        // The window went, this Cavvy is stopping, or another sign-in asked for the port, meanwhile.
        if (!this.host.clients.has(client) || this.host.stopping) throw new RpcError("Disconnected", "disconnected");
        if (this.mcpAsked.get(port) !== asked) throw new RpcError("Another sign-in started on this port. Start this one again.", "failed");
        const page = (title: string, body: string, status = 200) => new Response(`<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:15px system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1rem;color:#222"><h2>${title}</h2><p>${body}</p></body>`, { status, headers: { "Content-Type": "text/html; charset=utf-8", Connection: "close" } });
        const failed = () => page("Sign-in didn't finish", `Go back to ${APP_TITLE} and start it again.`, 400);
        // The same sign-in started again takes the place of the one before it on its port.
        this.mcpCallbacks.get(port)?.stop();
        const entry = {
            client,
            stop: () => {
                clearTimeout(timer);
                if (this.mcpCallbacks.get(port) === entry) this.mcpCallbacks.delete(port);
                void listener?.stop();
            },
        };
        const timer = setTimeout(() => entry.stop(), 5 * 60_000);
        let listener: ReturnType<typeof Bun.serve> | undefined;
        try {
            listener = Bun.serve({
                hostname: "127.0.0.1",
                port,
                fetch: async (req) => {
                    const q = new URL(req.url);
                    if (req.method !== "GET" || q.pathname !== "/callback") return new Response("Not found", { status: 404, headers: { Connection: "close" } });
                    // Another sign-in's answer (an old tab, another server's): not this server's to see.
                    if (q.searchParams.get("state") !== state || q.search.length > 4001) return failed();
                    const r = (await server.ask("mcp.callback", { query: q.search.slice(1) }, 15_000).catch(() => undefined)) as { status?: unknown } | undefined;
                    if (r?.status !== 200) return failed();
                    // Done: nothing more is answered here.
                    setTimeout(entry.stop, 1000);
                    return page("Signed in", `You can close this tab and go back to ${APP_TITLE}.`);
                },
            });
        } catch {
            clearTimeout(timer);
            throw new RpcError(`Port ${port} is in use on this computer, so the sign-in can't finish here. Close what's using it, then try again.`, "failed");
        }
        this.mcpCallbacks.set(port, entry);
        return null;
    }

    /** A window went away: the ports it had brought here, and the sign-ins it was waiting for. */
    drop(client: EngineClient) {
        for (const key of [...this.forwards.keys()]) this.letGo(client, key);
        for (const c of [...this.mcpCallbacks.values()]) if (c.client === client) c.stop();
    }

    /** This Cavvy is stopping: no port of this machine stays taken for it. */
    stop() {
        for (const c of [...this.mcpCallbacks.values()]) c.stop();
        for (const f of this.forwards.values()) void f.opening.then((x) => x.close(), () => undefined);
        this.forwards.clear();
    }

    /** Brings `port` of a server here under the same number. One per port, however many windows show the card: each holds it until it lets go or goes. */
    async forward(client: EngineClient, server: ServerEntry, port: number) {
        const key = `${server.name}:${port}`;
        let f = this.forwards.get(key);
        if (!f) {
            const opening = import("../servers/sign-in-host").then((m) => m.forwardPort(server, port));
            f = { opening, clients: new Set() };
            this.forwards.set(key, f);
            opening.catch(() => this.forwards.get(key) === f && this.forwards.delete(key));
        }
        f.clients.add(client);
        try {
            await f.opening;
        } catch (e) {
            throw new RpcError(e instanceof Error ? e.message : String(e), "failed");
        }
        // The window went while it opened.
        if (!this.host.clients.has(client)) this.letGo(client, key);
    }

    unforward(client: EngineClient, name: string, port: number) {
        this.letGo(client, `${name}:${port}`);
    }

    private letGo(client: EngineClient, key: string) {        const f = this.forwards.get(key);
        if (!f?.clients.delete(client) || f.clients.size) return;
        this.forwards.delete(key);
        void f.opening.then((x) => x.close(), () => undefined);
    }
}
