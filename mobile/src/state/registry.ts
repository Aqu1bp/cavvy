// The machines this phone has been given, kept across launches, and turning
// each into a connection. The Mac's sign-in token stays in the Keychain.

import { addMachine, machineById, removeMachine } from "./app";
import type { Transport } from "./machine";
import { readJson, secrets, writeJson } from "./persist";
import { Store } from "./store";
import { macTransport, serverTransport } from "../link/transports";

export interface DevConfig {
    kind: "dev";
    id: "dev";
    name: string;
    /** ws://127.0.0.1:<port>/ws: a Cavvy the simulator reaches on the Mac's own loopback. */
    url: string;
}

export interface MacConfig {
    kind: "mac";
    /** "mac:<phone id on that Mac>". */
    id: string;
    name: string;
    hosts: string[];
    port: number;
    /** The Mac's certificate's SHA-256, base64url: the only certificate taken for it. */
    pin: string;
    phone: string;
}

export interface ServerConfig {
    kind: "server";
    /** "server:<mac id>:<name>". */
    id: string;
    name: string;
    host: string;
    port: number;
    user: string;
    hostKeys: string[];
    /** The Mac that put this phone's key there, and the phone's id there (its machine id on the server too). */
    mac: string;
    phone: string;
    state: "ready" | "adding" | "failed" | "unsupported";
    problem?: string;
}

export type MachineConfig = DevConfig | MacConfig | ServerConfig;

export const configs = new Store<MachineConfig[]>(readJson("machines", []));
configs.subscribe(() => writeJson("machines", configs.get(), true));

function transportFor(c: MachineConfig): Transport | undefined {
    switch (c.kind) {
        case "dev":
            return devTransport(c);
        case "mac":
            return macTransport(c, () => configs.get());
        case "server":
            return c.state === "ready" ? serverTransport(c) : undefined;
    }
}

function devTransport(c: DevConfig): Transport {
    return {
        async open() {
            const token = (await secrets.get(`token-${c.id}`)) ?? "";
            return { url: c.url, protocols: ["cavvy.v1", `auth.${token}`] };
        },
        close() {},
    };
}

interface PhoneServer {
    name: string;
    host: string;
    port: number;
    user: string;
    hostKeys: string[];
    state: ServerConfig["state"];
    problem?: string;
}

/** The servers a Mac put this phone's key on, as it says: added, changed and gone here to match. */
function syncServers(mac: MacConfig, list: PhoneServer[]) {
    const next: ServerConfig[] = list.map((x) => ({ kind: "server", id: `server:${mac.id}:${x.name}`, name: x.name, host: x.host, port: x.port, user: x.user, hostKeys: x.hostKeys, mac: mac.id, phone: mac.phone, state: x.state, ...(x.problem ? { problem: x.problem } : {}) }));
    const before = configs.get().filter((c): c is ServerConfig => c.kind === "server" && c.mac === mac.id);
    const same = (a: ServerConfig, b: ServerConfig) => JSON.stringify(a) === JSON.stringify(b);
    for (const old of before) if (!next.some((n) => n.id === old.id)) removeMachine(old.id);
    configs.set((all) => [...all.filter((c) => !(c.kind === "server" && c.mac === mac.id)), ...next]);
    for (const n of next) {
        const old = before.find((b) => b.id === n.id);
        if (old && same(old, n)) continue;
        const t = transportFor(n);
        if (t) addMachine(n.id, n.name, "server", t);
        else removeMachine(n.id);
    }
}

function add(c: MachineConfig) {
    const t = transportFor(c);
    if (!t) return removeMachine(c.id);
    const m = addMachine(c.id, c.name, c.kind, t);
    if (c.kind !== "mac") return;
    // The Mac says which servers this phone may reach, and keeps saying as that changes.
    m.onOpen(() => {
        void m
            .call("phone.servers" as never, {} as never)
            .then((r: { servers?: PhoneServer[] }) => r?.servers && syncServers(c, r.servers))
            .catch(() => undefined);
    });
    m.on((ev) => {
        const e = ev as unknown as { type: string; servers?: PhoneServer[] };
        if (e.type === "phone.servers" && e.servers) syncServers(c, e.servers);
    });
}

/** Connects to every machine the phone knows. */
export function startAll() {
    for (const c of configs.get()) add(c);
}

export async function saveMachine(c: MachineConfig, token?: string) {
    if (token !== undefined) await secrets.set(`token-${c.id}`, token);
    configs.set((all) => [...all.filter((x) => x.id !== c.id), c]);
    add(c);
}

export async function forgetMachine(id: string) {
    const gone = configs.get().filter((x) => x.id === id || (x.kind === "server" && x.mac === id));
    for (const c of gone) removeMachine(c.id);
    await secrets.remove(`token-${id}`).catch(() => undefined);
    configs.set((all) => all.filter((x) => !gone.includes(x)));
}

/** Forgets a Mac, and tells it to stop listing this phone when it can be reached. True: it was told. */
export async function forgetMac(mac: MacConfig): Promise<boolean> {
    const m = machineById(mac.id);
    const told = m?.open ? await m.call("phones.remove", { id: mac.phone }, 5000).then(() => true, () => false) : false;
    await forgetMachine(mac.id);
    return told;
}

/**
 * A Mac paired again takes the place of what the phone had for it: the same certificate, or the same name at the
 * same address and port (Cavvy set up again there has a new certificate: the old one won't answer there again).
 * An address alone isn't enough: another network can give the same one to another Mac.
 */
export async function savePairedMac(c: MacConfig, token: string) {
    await saveMachine(c, token);
    const same = (old: MacConfig) => old.pin === c.pin || (old.name === c.name && old.port === c.port && old.hosts.some((h) => c.hosts.includes(h)));
    for (const old of configs.get()) if (old.kind === "mac" && old.id !== c.id && same(old)) void forgetMac(old);
}

export const macToken = (id: string) => secrets.get(`token-${id}`);
