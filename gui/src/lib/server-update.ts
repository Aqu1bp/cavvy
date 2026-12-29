// Bringing a server's Cavvy up to this computer's, from a window that isn't waiting on it (the window that is,
// asks in its cover: Servers.tsx MachineCover). Offered when this computer's Cavvy says the one there is behind.

import type { Rpc } from "./rpc";
import { homeRpc } from "./machines";
import { reportError, rpc, toast, withdrawToast } from "../state/app";

/** How long the offer, and the question when updating would stop work, stay: long enough to read and reach. */
const OFFER_MS = 20_000;

/** The longest "Updating…" is said for, if nothing ends it: a build sent over a slow line. */
const UPDATE_MS = 10 * 60_000;
const offerText = (name: string) => `${name} runs another version of Cavvy`;

interface Update {
    busy: boolean;
    question?: string;
}

interface PhoneUpdate {
    computer: string;
    introduced(): void;
    refresh(): void;
}

const updates = new WeakMap<Rpc, Map<string, Update>>();

/** Removing an entry retires any pending question about that server. */
export function forgetUpdate(link: Rpc, name: string) {
    const held = updates.get(link);
    const question = held?.get(name)?.question;
    if (question) withdrawToast(question);
    held?.delete(name);
}

export function updateServer(name: string, stop = false) {
    return updateServerOn(homeRpc(rpc), name, undefined, { stop });
}

/** Remember the connection and which question is still live. An earlier
 * toast must never approve stopping work on a later update. */
export async function updateServerOn(link: Rpc, name: string, phone?: PhoneUpdate, answers: { stop?: boolean; trust?: string[] } = {}): Promise<void> {
    const held = updates.get(link) ?? new Map<string, Update>();
    updates.set(link, held);
    if (held.get(name)?.busy) return;
    forgetUpdate(link, name);
    const current: Update = { busy: true };
    held.set(name, current);
    const ask = (text: string, label: string, reply: typeof answers, ms: number) => {
        current.question = text;
        toast(text, "warn", { label, run: () => {
            if (held.get(name) === current) return updateServerOn(link, name, phone, reply);
        } }, ms);
    };
    if (!phone) withdrawToast(offerText(name));
    const under = `Updating ${name}…`;
    toast(under, "info", undefined, UPDATE_MS);
    try {
        const r = await link.call("servers.update", { name, ...answers });
        if (held.get(name) !== current) return;
        if (r.status === "updated") {
            phone?.introduced();
            toast(r.note ?? `Updated ${name}`, "success");
        } else if (r.status === "busy") {
            const n = r.working + r.waiting;
            ask(`${n} ${n === 1 ? "session" : "sessions"} on ${name} would stop`, "Update anyway", { stop: true }, phone ? 30_000 : OFFER_MS);
        } else if (r.status === "unknown-host") {
            if (phone) {
                const trust = r.unknown.fingerprints;
                ask(`${phone.computer} hasn't seen ${name}'s key before: ${trust.join(", ")}`, "Trust", { ...answers, trust }, 60_000);
            } else reportError(new Error(`${name}'s key isn't one this computer has seen. Open ${name} to check it, then update.`));
        } else reportError(new Error([r.problem.message, r.problem.detail, r.problem.fix].filter(Boolean).join(" ")));
    } catch (e) {
        reportError(e);
    } finally {
        current.busy = false;
        if (!current.question && held.get(name) === current) held.delete(name);
        withdrawToast(under);
        phone?.refresh();
    }
}

/** The servers the user has been told are behind, in this window: each once. */
const told = new Set<string>();

/** This computer's Cavvy says `name` runs another build (or no longer does): offered once, with the way to update it. */
export function serverBehind(name: string, behind: boolean | undefined) {
    const offer = offerText(name);
    if (!behind) {
        told.delete(name);
        // Level now (updated from the menu, or from another window): the offer isn't left to press.
        withdrawToast(offer);
        return;
    }
    if (told.has(name) || updates.get(homeRpc(rpc))?.get(name)?.busy) return;
    told.add(name);
    toast(offer, "info", { label: "Update", run: () => void updateServer(name) }, OFFER_MS);
}
