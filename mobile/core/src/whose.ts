// Which machine something asked of several is taken from.

import { SERVER_NAME } from "../../../src/servers/name";
import { peerHome, peerServer } from "../../../src/agent/peer-address";
import type { Machine } from "./hub";

/**
 * Of what several machines say of their sessions, only what a session's own machine does: one they each have a copy of
 * is the first's that lists it, as in the list of sessions; not listed, the first's that says something of it.
 * `listed`: each machine's sessions, in the machines' order.
 */
export function ofItsMachine<T extends { session: string; machine?: string }>(said: readonly T[], listed: Iterable<readonly [session: string, machine: string]>): T[] {
    const whose = new Map<string, string | undefined>();
    for (const [session, machine] of listed) if (!whose.has(session)) whose.set(session, machine);
    return said.filter((x) => (whose.has(x.session) ? whose : whose.set(x.session, x.machine)).get(x.session) === x.machine);
}

/** A machine as others know it, for an agent there: a server by its name, a computer as its servers call it (src/server/far-peers.ts HOME_NAME). */
export function peerName(m: { key: string; as?: string; via?: string; platform: string } | undefined): string {
    const mac = m?.platform === "darwin";
    const name = [m?.as, m?.key].find((n) => n !== undefined && SERVER_NAME.test(n));
    // A Mac with a plain name may be either: one that another machine brought is that one's server.
    return name && (m!.via || !mac) ? name : peerHome(mac);
}

/** What the machine `by` calls `m`, when it brings it. */
export const calledBy = (m: Machine, by: string) => (m.via === by ? (m.as ?? m.name) : m.also?.[by]);

/** Resolve only names shared with the recipient. Two computers may use the same name for different servers. */
export function peerMachine(all: readonly Machine[], receiver: Machine, name: string): string | undefined {
    const paired = all.filter((m) => !m.removed && !m.old);
    const homes = receiver.via ? paired.filter((m) => calledBy(receiver, m.id) !== undefined) : [receiver];
    const matches = new Set<string>();
    for (const home of homes) {
        const server = peerServer(name, !!receiver.via, home.platform === "darwin");
        if (!server) matches.add(home.key);
        else {
            for (const m of paired) if (calledBy(m, home.id) === server) matches.add(m.key);
        }
    }
    return matches.size === 1 ? matches.values().next().value : undefined;
}
