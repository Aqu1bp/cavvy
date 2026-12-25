// What a session here asks about the sessions on the user's other machines: on a server, through the user's own computer (its hub), which answers each call or goes away.
import { listServers } from "../servers/store";
import { randomUUID } from "crypto";
import { serverFarPeers, PEERS_WAIT_MS, homeFarPeers, type ServerAsk } from "./far-peers";
import { PeerError, type FarPeers } from "../agent/peers";
import type { EngineClient } from "./engine";

export interface PeerHubHost {
    /** This is a server: what it asks goes through the user's own computer. */
    isAway(): boolean;
    /** On the user's own computer: the servers it's connected to now. */
    connectedServers(): Map<string, ServerAsk>;
}

export class PeerHub {
    constructor(private readonly host: PeerHubHost) {}

    /** On a server: the user's own computers connected here that answer for the other machines' sessions (far-peers.ts), the latest last. */
    private readonly hubs = new Set<EngineClient>();

    /** Asked of a hub, and not answered yet. */
    private readonly calls = new Map<string, { client: EngineClient; resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();

    /** This client answers for the other machines from now on. */
    join(client: EngineClient) {
        this.hubs.delete(client);
        this.hubs.add(client);
    }

    /** A hub's answer to a call; one to a call that isn't its own, or is over, is nothing. */
    answer(client: EngineClient, callId: string, r: { result: unknown } | { error: string }) {
        const call = this.calls.get(callId);
        if (!call || call.client !== client) return;
        this.calls.delete(callId);
        clearTimeout(call.timer);
        if ("error" in r) call.reject(new PeerError(r.error.slice(0, 1000)));
        else call.resolve(r.result);
    }

    /** It's gone, and whatever it was asked with it. */
    leave(client: EngineClient) {
        this.hubs.delete(client);
        this.end(client);
    }

    /** This Cavvy is stopping: nothing waits for an answer any more. */
    stop() {
        this.hubs.clear();
        this.end();
    }

    /** Ends what `client` was asked, or everything asked. */
    private end(client?: EngineClient) {
        for (const [id, c] of this.calls) {
            if (client && c.client !== client) continue;
            this.calls.delete(id);
            clearTimeout(c.timer);
            c.reject(new PeerError("Cavvy on your computer went away before it answered."));
        }
    }

    /** What a session here reaches the user's other machines' sessions through, if anything (far-peers.ts). */
    farPeers(): FarPeers | undefined {
        if (this.host.isAway()) {
            return serverFarPeers((op, params) => {
                const client = [...this.hubs].at(-1);
                if (!client) return Promise.reject(new PeerError("Sessions on your other machines are reached through Cavvy on your computer, which isn't connected to this server right now."));
                const callId = randomUUID();
                return new Promise((resolve, reject) => {
                    const timer = setTimeout(() => {
                        this.calls.delete(callId);
                        reject(new PeerError("Cavvy on your computer didn't answer in time."));
                    }, PEERS_WAIT_MS);
                    (timer as { unref?: () => void }).unref?.();
                    this.calls.set(callId, { client, resolve, reject, timer });
                    client.send({ type: "peers.call", callId, op, params });
                });
            });
        }
        // The user's computer: only while it has servers.
        try {
            if (!listServers().length) return undefined;
        } catch {
            return undefined;
        }
        return homeFarPeers(() => this.host.connectedServers());
    }
}
