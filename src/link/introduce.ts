// The user's servers and their phones: a phone paired with this computer is let in by each server too, over the
// connection this computer already has there, so one code brings them all and they work with this computer off.
// Removed here, it's removed there: at once, or as soon as a server that's away is back.

import { randomUUID } from "crypto";
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { cavvyHome } from "../config/paths";
import { writeJson } from "../config/settings";
import type { MachineCard } from "./link";
import { PHONE_ID, type Phone } from "./store";

/** A server as this needs it (src/servers/watch.ts MachineWatch). */
export interface ServerAsk {
    ask(method: "phones.allow" | "phones.remove" | "phones.leave", params: Record<string, unknown>, ms?: number): Promise<unknown>;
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

/**
 * Phones removed here whose servers haven't all heard: by server (where it is, as its name can be another's later), each with which removal it was (a phone can be paired
 * again and removed again meanwhile). A map: an ssh host can be called "constructor". One that can't be read isn't taken
 * for none: what's in it would be lost.
 */
type Removals = Map<string, Map<string, string>>;
function removals(): Removals {
    if (!existsSync(removalsFile())) return new Map();
    try {
        const v = JSON.parse(readFileSync(removalsFile(), "utf-8")) as Record<string, Record<string, unknown>>;
        return new Map(Object.entries(v).map(([k, ids]) => [k, new Map(Object.entries(ids).filter(([id]) => PHONE_ID.test(id)).map(([id, which]) => [id, String(which)]))]));
    } catch (e) {
        throw new Error(`${removalsFile()} can't be read: ${(e as Error).message}`);
    }
}
function keep(all: Removals) {
    writeJson(removalsFile(), Object.fromEntries([...all].filter(([, ids]) => ids.size).map(([k, ids]) => [k, Object.fromEntries(ids)])), 0o600);
}

const relayOk = (v: unknown): v is string => typeof v === "string" && v.length <= 300 && /^https?:\/\/[^\s]+$/.test(v);

/**
 * Lets `phone` in on every server that's connected. `known`: every server's name; `up`: those connected now. Call it
 * with a phone that's on the list at that moment: each server is asked before anything else can remove it, so what a
 * removal then says comes after.
 */
export async function introduce(phone: Phone, known: string[], up: Map<string, ServerAsk>): Promise<Introductions> {
    // Paired again after it was removed: a server still to hear of that isn't told any more.
    const all = removals();
    if ([...all.values()].filter((ids) => ids.delete(phone.id)).length) keep(all);
    const waiting: Introductions["waiting"] = known.filter((n) => !up.has(n)).map((name) => ({ name, why: "away" }));
    const machines = await Promise.all(
        [...up].map(async ([name, server]): Promise<MachineCard | undefined> => {
            try {
                const r = (await server.ask("phones.allow", { id: phone.id, name: phone.name, pairedAt: phone.addedAt }, ASK_MS)) as Partial<MachineCard> | null;
                if (typeof r?.id !== "string" || !PHONE_ID.test(r.id)) throw new Error("not a machine");
                // Called what the user calls it here, whatever it calls itself.
                return { id: r.id, name, ...(r.brings === true && { brings: true }), platform: r.platform === "darwin" ? "darwin" : "linux", ...(relayOk(r.relay) ? { relay: r.relay } : {}) };
            } catch (e) {
                const code = (e as { code?: string }).code;
                // Removed there by the user: it isn't waited for.
                if (code !== "removed") waiting.push({ name, why: code === "unknown_method" ? "old" : "away" });
                return undefined;
            }
        }),
    );
    return { machines: machines.filter((m) => m !== undefined), names: known, waiting };
}

/** A phone was removed on this computer: every server is to hear it (settle), however long that takes. */
export function forget(phone: string, known: string[]): void {
    const all = removals();
    const which = randomUUID();
    for (const name of known) all.set(name, (all.get(name) ?? new Map<string, string>()).set(phone, which));
    keep(all);
}

/** Whether server `name` still has something to hear. */
export const owed = (name: string): boolean => !!removals().get(name)?.size;

/** Tells server `name`, connected now, what it still has to hear. False: it couldn't take it all, and is to be told again. */
export async function settle(name: string, server: ServerAsk): Promise<boolean> {
    for (;;) {
        // As it's now each time: one paired again meanwhile isn't removed.
        const [id, which] = [...(removals().get(name) ?? [])][0] ?? [];
        if (!id) return true;
        try {
            await server.ask("phones.remove", { id }, ASK_MS);
        } catch (e) {
            // From before phones. It may have been put back to that, with the list of a later one still there: told once it
            // knows phones again.
            return (e as { code?: string }).code === "unknown_method";
        }
        const now = removals();
        // Removed again since: that's still to be heard.
        if (now.get(name)?.get(id) === which) now.get(name)!.delete(id), keep(now);
    }
}
