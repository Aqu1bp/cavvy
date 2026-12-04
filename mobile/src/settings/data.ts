// What Settings asks of each machine, and keeps while the app runs: a machine
// that isn't connected still shows what it last said (its controls off), and a
// screen opened again shows that at once while it asks again.

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import type { AccountInfo, GuiSettings, HelloResult, ProviderInfo } from "@shared/protocol";
import { machines, models, readSettings, say, settings } from "../state/app";
import type { Machine, MachineStatus, Phase } from "../state/machine";
import { configs, type MacConfig, type ServerConfig } from "../state/registry";
import { Store, useStore } from "../state/store";

/** What each machine last said, by `<machine id>|<what>`. */
const kept = new Store<Record<string, unknown>>({});

export function keep(key: string, value: unknown) {
    kept.set((all) => ({ ...all, [key]: value }));
}

export function keptValue<T>(key: string): T | undefined {
    return kept.get()[key] as T | undefined;
}

export const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

const OFF = new Store<MachineStatus>({ phase: "off", attempt: 0 });

/** The machine by its id, as long as the phone has it. */
export function useMachine(id: string | undefined): Machine | undefined {
    return useStore(machines, (all) => all.find((e) => e.machine.id === id)?.machine);
}

export function usePhaseOf(m: Machine | undefined): Phase {
    const st = m?.status ?? OFF;
    return useSyncExternalStore(st.subscribe, () => st.get().phase);
}

/** Connected now (a hook: the machine's own `open` isn't something a render can follow). */
export function useOpen(m: Machine | undefined): boolean {
    return usePhaseOf(m) === "open";
}

/** What each machine said of itself when it last connected: its version and platform still show while it's away. */
const lastHello = new Map<string, HelloResult>();

/** The machine's hello (version, platform, home folder), as of its last connection. */
export function useHello(m: Machine | undefined): HelloResult | undefined {
    const st = m?.status ?? OFF;
    return useSyncExternalStore(st.subscribe, () => {
        if (!m) return undefined;
        if (m.hello) lastHello.set(m.id, m.hello);
        return lastHello.get(m.id);
    });
}

/** The machines connected now, as their ids (one string, so it's the same while they are). */
export function useOpenIds(): string {
    const all = useStore(machines);
    const subscribe = useCallback(
        (fn: () => void) => {
            const offs = all.map((e) => e.machine.status.subscribe(fn));
            return () => offs.forEach((off) => off());
        },
        [all],
    );
    return useSyncExternalStore(subscribe, () =>
        all
            .filter((e) => e.machine.open)
            .map((e) => e.machine.id)
            .join("\n"),
    );
}

/** What a machine that isn't open says about itself: "Can't reach MacBook", "Connecting…". */
export function useAway(m: Machine | undefined): string | undefined {
    const st = m?.status ?? OFF;
    return useSyncExternalStore(st.subscribe, () => {
        const s = st.get();
        if (!m) return "Not connected";
        if (s.phase === "open") return undefined;
        if (s.phase === "connecting" || (s.phase === "retrying" && s.attempt <= 1)) return "Connecting…";
        return s.problem?.message && s.problem.message !== "Reconnecting…" ? s.problem.message : `${m.name} isn't connected.`;
    });
}

/**
 * Something asked of a machine each time it connects (and now, if it is), kept under `what`. `data` is what it last
 * said (this run), `error` why the last ask failed, `loading` while the first answer is on its way.
 */
export function useAsk<T>(m: Machine | undefined, what: string, ask: (m: Machine) => Promise<T>) {
    const key = `${m?.id}|${what}`;
    const data = useStore(kept, (all) => all[key] as T | undefined);
    const [error, setError] = useState<string>();
    const [loading, setLoading] = useState(false);
    const load = useCallback(() => {
        if (!m?.open) return;
        setLoading(true);
        ask(m)
            .then((v) => {
                keep(key, v);
                setError(undefined);
            })
            .catch((e) => setError(errorText(e)))
            .finally(() => setLoading(false));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [m, key]);
    useEffect(() => (m ? m.onOpen(load) : undefined), [m, load]);
    const set = useCallback((v: T) => keep(key, v), [key]);
    return { data, error, loading: loading && data === undefined, busy: loading, reload: load, set };
}

/** What `useAsk` keeps for a machine, without asking (a sheet over the screen that asked). */
export function useKept<T>(m: Machine | undefined, what: string): T | undefined {
    return useStore(kept, (all) => all[`${m?.id}|${what}`] as T | undefined);
}

/** The providers a machine has (Settings → Providers), asked again after a change there. */
export const PROVIDERS = "providers";

export function reloadProviders(m: Machine) {
    return m.call("providers.list", {}).then((v) => keep(`${m.id}|${PROVIDERS}`, v));
}

export function useProviders(m: Machine | undefined) {
    return useAsk<ProviderInfo[]>(m, PROVIDERS, (x) => x.call("providers.list", {}));
}

/** After a provider changed: its models (asked again when next shown), settings (a default model it set). */
export function providersChanged(m: Machine) {
    models.set((all) => {
        const { [m.id]: _gone, ...rest } = all;
        return rest;
    });
    readSettings(m);
    return reloadProviders(m).catch(() => undefined);
}

/** A change to the machine's settings, shown at once; what it answers is kept, or what was there comes back. */
export async function updateSettings(m: Machine, patch: GuiSettings): Promise<boolean> {
    const before = settings.get()[m.id];
    settings.set((all) => ({ ...all, [m.id]: { ...(all[m.id] ?? {}), ...patch } }));
    try {
        const s = await m.call("settings.update", { patch });
        settings.set((all) => ({ ...all, [m.id]: s }));
        return true;
    } catch (e) {
        settings.set((all) => ({ ...all, [m.id]: before ?? {} }));
        say(errorText(e) || "Couldn't change it", "error");
        return false;
    }
}

/** The Mac a server came from (its key was put there by that Mac), or the phone's first Mac. */
export function macOf(id: string | undefined): MacConfig | undefined {
    const all = configs.get();
    const c = all.find((x) => x.id === id);
    const macId = c?.kind === "server" ? c.mac : c?.kind === "mac" ? c.id : undefined;
    return (all.find((x) => x.kind === "mac" && x.id === macId) ?? all.find((x) => x.kind === "mac")) as MacConfig | undefined;
}

export function serverConfig(id: string | undefined): ServerConfig | undefined {
    const c = configs.get().find((x) => x.id === id);
    return c?.kind === "server" ? c : undefined;
}

/** Machines that hold servers and phones: a Mac, or the development server standing in for one. */
export const holdsServers = (m: Machine) => m.kind === "mac" || m.kind === "dev";

/** A version 4 UUID: an account's id on its machine (letters, digits and dashes). */
export function uuid(): string {
    const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16));
    hex[12] = "4";
    hex[16] = ((parseInt(hex[16]!, 16) & 3) | 8).toString(16);
    const s = hex.join("");
    return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

/** "6m ago", "just now"; an older one by its date. */
export function agoText(t: string): string {
    return t === "now" ? "just now" : /^\d+[mhd]$/.test(t) ? `${t} ago` : t;
}

/** The CLIs report plans in lower case ("max", "plus"). */
export const planLabel = (plan?: string) => (plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : undefined);

/** What's wrong with an account, if anything: signed in says nothing. */
export const accountStatus = (a: AccountInfo) => (a.invalid ? "Unavailable" : a.signedIn === false ? "Not signed in" : a.signedIn === undefined ? "Status not checked" : undefined);
