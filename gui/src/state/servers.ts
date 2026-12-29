// The user's servers as this computer's Cavvy lists them, for the parts of a window that aren't the Machines menu
// (Settings → Providers says what each still lacks: lib/server-needs.ts). Asked for when something shows it, and
// again after what changes it: nothing polls.
//
// Loaded with the servers' own code (components/Servers.tsx, which hands it on): nothing that starts with the
// window imports this, so a window without servers doesn't carry it.

import { createSignal } from "solid-js";
import type { ServerSummary, ServerSyncItemResult } from "@shared/protocol";
import type { Rpc } from "../lib/rpc";
import { forgetUpdate } from "../lib/server-update";
import { homeRpc } from "../lib/machines";
import { os } from "../lib/platform";
import { reportError, rpc, toast } from "./app";
import { terminalActions } from "./ui";

/** What the user's own machine is called beside its servers. */
export const HERE = os === "macos" ? "This Mac" : "This computer";

export const [serverList, setServerList] = createSignal<ServerSummary[]>([]);
/** Counts up when something was done on a server from here that its providers follow: what shows them reads them again. */
export const [serverTouched, setServerTouched] = createSignal(0);

/** As the user's own computer lists them, in a window on a server too. */
export async function refreshServerList(): Promise<void> {
    try {
        setServerList((await homeRpc(rpc).call("servers.list", {})).servers);
    } catch {
        // No list: nothing is said about servers.
    }
}

// Names are local to the computer managing the server. In particular two
// computers on one phone can both have a server called "build".
const choices = new WeakMap<Rpc, Map<string, object>>();

/** Report a choice once the remote copy (or removal of keys) has answered.
 * A later switch wins even if the first reply arrives last. */
export async function syncServerOn(link: Rpc, name: string, next: boolean, changed?: (synced: boolean) => void, undo?: () => Promise<void>): Promise<void> {
    let pending = choices.get(link);
    if (!pending) choices.set(link, pending = new Map());
    const turn = {};
    pending.set(name, turn);
    try {
        await link.call("servers.setSync", { name, on: next });
        changed?.(false);
        const r = (await link.call("servers.sync", { name })).results[0];
        changed?.(true);
        if (pending.get(name) === turn) saySync(name, next, r, undo);
    } catch (e) {
        if (pending.get(name) === turn) reportError(e);
    } finally {
        if (pending.get(name) === turn) pending.delete(name);
    }
}

export async function setServerSync(name: string, next: boolean, changed: () => void = () => {}): Promise<void> {
    const refresh = (synced: boolean) => {
        changed();
        void refreshServerList();
        if (synced) setServerTouched((n) => n + 1);
    };
    await syncServerOn(homeRpc(rpc), name, next, refresh, () => setServerSync(name, true, changed));
}

/** Only the entry is removed. A rented machine stays rented. Undo has to
 * go through the same computer even after the user switches machines. */
export async function removeServerOn(link: Rpc, name: string, rented?: boolean, changed?: () => void) {
    await link.call("servers.remove", { name });
    choices.get(link)?.delete(name);
    forgetUpdate(link, name);
    changed?.();
    toast(rented ? `Removed ${name}. Its server still runs.` : `Removed ${name}`, "info", {
        label: "Undo",
        run: async () => {
            await link.call("servers.restore", { name });
            changed?.();
        },
    });
}

/** How turning sync on or off went, by what the server answered. */
export function saySync(name: string, on: boolean, r: ServerSyncItemResult | undefined, undo?: () => Promise<void>) {
    if (on) {
        toast(r?.ok ? `Syncing ${name}` : (r?.error ?? `Couldn't sync ${name}`), r?.ok ? "info" : "error");
    } else if (r?.keysLeft?.length) {
        toast(r.error ?? `Couldn't remove your API keys from ${name}`, "error");
    } else if (r && (r.ok || r.warnings?.length)) {
        // Answered, even with something else to say: the keys were dealt with.
        toast(`${name} no longer syncs`, "info", undo && { label: "Undo", run: undo });
    } else {
        toast(`Your keys leave ${name} when it reconnects`, "warn");
    }
}

/** A sign-in on a server ended: it's asked how it stands now, and the list follows. */
export async function serverSignedIn(name: string): Promise<void> {
    await homeRpc(rpc).call("servers.sync", { name }).catch(() => undefined);
    await refreshServerList();
    setServerTouched((n) => n + 1);
}

terminalActions.serverSignedIn = (name) => void serverSignedIn(name);
terminalActions.accountsChanged = () => setServerTouched((n) => n + 1);
