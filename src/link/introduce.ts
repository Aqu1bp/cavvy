// The user's servers and their phones: a phone paired with this computer is let in by each server too, over the
// connection this computer already has there, so one code brings them all and they work with this computer off.
// Removed here, it's removed there: at once, or as soon as a server that's away is back.

import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { cavvyHome } from "../config/paths";
import { writeJson } from "../config/settings";
import type { MachineCard } from "./link";
import { PHONE_ID, type Phone } from "./store";

/** A server as this needs it (src/servers/watch.ts MachineWatch). */
export interface ServerAsk {
    ask(method: "phones.allow" | "phones.remove", params: Record<string, unknown>, ms?: number): Promise<unknown>;
}

/** What a phone is told of the user's other machines. */
export interface Introductions {
    /** Those that let it in. */
    machines: MachineCard[];
    /** Every one this computer knows: one the phone has that isn't here was removed. */
    names: string[];
    /** Those it can't be let in by now, and why ("away": it's asked again; "old": its Cavvy is from before phones). */
    waiting: { name: string; why: "away" | "old" }[];
}

const ASK_MS = 8000;
const removalsFile = () => join(cavvyHome(), "server", "link", "removals.json");

/** Phones removed here whose servers haven't all heard: by server. */
function removals(): Record<string, string[]> {
    if (!existsSync(removalsFile())) return {};
    try {
        const v = JSON.parse(readFileSync(removalsFile(), "utf-8")) as Record<string, unknown>;
        return Object.fromEntries(Object.entries(v).map(([k, ids]) => [k, (Array.isArray(ids) ? ids : []).filter((i): i is string => typeof i === "string" && PHONE_ID.test(i))]));
    } catch {
        return {};
    }
}
function keep(all: Record<string, string[]>) {
    writeJson(removalsFile(), Object.fromEntries(Object.entries(all).filter(([, ids]) => ids.length)), 0o600);
}

const relayOk = (v: unknown): v is string => typeof v === "string" && v.length <= 300 && /^https?:\/\/[^\s]+$/.test(v);

/** Lets `phone` in on every server that's connected. `known`: every server's name; `up`: those connected now. */
export async function introduce(phone: Phone, known: string[], up: Map<string, ServerAsk>): Promise<Introductions> {
    // Paired again after it was removed: a server still to hear of that isn't told any more.
    const all = removals();
    if (Object.values(all).some((ids) => ids.includes(phone.id))) keep(Object.fromEntries(Object.entries(all).map(([k, ids]) => [k, ids.filter((i) => i !== phone.id)])));
    const waiting: Introductions["waiting"] = known.filter((n) => !up.has(n)).map((name) => ({ name, why: "away" }));
    const machines = await Promise.all(
        [...up].map(async ([name, server]): Promise<MachineCard | undefined> => {
            try {
                const r = (await server.ask("phones.allow", { id: phone.id, name: phone.name }, ASK_MS)) as Partial<MachineCard> | null;
                if (typeof r?.id !== "string" || !PHONE_ID.test(r.id)) throw new Error("not a machine");
                // Called what the user calls it here, whatever it calls itself.
                return { id: r.id, name, platform: r.platform === "darwin" ? "darwin" : "linux", ...(relayOk(r.relay) ? { relay: r.relay } : {}) };
            } catch (e) {
                waiting.push({ name, why: (e as { code?: string }).code === "unknown_method" ? "old" : "away" });
                return undefined;
            }
        }),
    );
    return { machines: machines.filter((m) => m !== undefined), names: known, waiting };
}

/** A phone was removed on this computer: every server is to hear it. */
export async function forget(phone: string, known: string[], up: Map<string, ServerAsk>): Promise<void> {
    const all = removals();
    for (const name of known) all[name] = [...new Set([...(all[name] ?? []), phone])];
    // Written before any is asked: Cavvy quitting now still leaves it to be done.
    keep(all);
    await Promise.all([...up].map(([name, server]) => settle(name, server)));
}

/** What server `name` still has to hear, now that it's connected. */
export async function settle(name: string, server: ServerAsk): Promise<void> {
    for (const id of removals()[name] ?? []) {
        try {
            await server.ask("phones.remove", { id }, ASK_MS);
        } catch (e) {
            // From before phones: it never let one in.
            if ((e as { code?: string }).code !== "unknown_method") return;
        }
        const now = removals();
        keep({ ...now, [name]: (now[name] ?? []).filter((x) => x !== id) });
    }
}
