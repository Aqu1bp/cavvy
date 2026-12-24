// The servers this machine knows: ~/.cavvy/servers.json. A server is somewhere
// reached over SSH that runs Cavvy for you (src/servers/host.ts); this file
// holds only how to reach it. No key and no sign-in is kept here: each
// connection signs in again over SSH (src/servers/connect.ts).

import { randomBytes } from "crypto";
import { existsSync, linkSync, readFileSync, rmSync, watch, writeFileSync } from "fs";
import { hostname } from "os";
import { basename, isAbsolute, join, resolve } from "path";
import { cavvyHome, ensureDir } from "../config/paths";
import { writeJson } from "../config/settings";

export interface ServerEntry {
    /** What you call it: `cavvy --server <name>`. */
    name: string;
    /** As ssh takes it: `user@host`, or a Host from ~/.ssh/config. */
    destination: string;
    port?: number;
    /** A private key file, when it isn't one ssh would find by itself: a full path, or one from home (`~/…`). */
    identityFile?: string;
    /** Where this server's host key is kept, when the user's ssh config keeps none for it (ssh.ts trustHostKey). */
    knownHostsFile?: string;
    /** A machine rented for this (an agent created it): what it is, what it costs, and how it's given back. */
    cloud?: ServerCloud;
    /** Opt-in: sync this machine's Cavvy API keys and MCP server secrets to this server. Never syncs CLI subscription credentials. */
    /**
     * Kept level with this machine: settings, skills, plugins, providers, API keys and MCP secrets, and the agent
     * CLIs it uses installed there (sign-ins never). False: nothing is. Left out: not asked yet, so it gets what
     * every server always had, skills and commands.
     */
    sync?: boolean;
    /** Sync was turned off: the keys it put there are still to be taken away. */
    takeBack?: boolean;
    addedAt: string;
}

export interface ServerCloud {
    /** Who it's rented from: "AWS Lightsail". */
    provider: string;
    /** Where it runs, as the provider's own words: "Mumbai". */
    where?: string;
    /** What it costs, as the user was told when they agreed: "$12/month". */
    cost?: string;
    /** The provider CLI's commands that delete it and what was made with it, each as words (no shell reads them). */
    teardown?: string[][];
}

interface StoreFile {
    servers?: ServerEntry[];
}

export class ServerError extends Error {}

export const serversFile = () => join(cavvyHome(), "servers.json");
/** This machine's id, as servers know it: its sign-ins and its runs on a server are under it. A file of its own, so making it never rewrites the list. */
export const desktopIdFile = () => join(cavvyHome(), "servers-id");

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** What a server's name may be (and so how another machine is named: `mac`, `build-box`). */
export const SERVER_NAME = NAME;
/** `user@host` or a config Host: nothing ssh could take for an option, and nothing a shell or a URL would read into. */
const DESTINATION = /^[A-Za-z0-9_][A-Za-z0-9_.@:%+[\]-]{0,252}$/;

function read(): StoreFile {
    const file = serversFile();
    if (!existsSync(file)) return {};
    let data: unknown;
    try {
        data = JSON.parse(readFileSync(file, "utf-8"));
    } catch {
        throw new ServerError(`${file} isn't valid JSON. Fix it or delete it.`);
    }
    const d = (data && typeof data === "object" ? data : {}) as StoreFile;
    const servers = (Array.isArray(d.servers) ? d.servers : []).filter((s): s is ServerEntry => {
        try {
            return Boolean(s) && typeof s === "object" && checked(s).name === s.name;
        } catch {
            return false;
        }
    });
    return { servers };
}

function write(data: StoreFile) {
    writeJson(serversFile(), data, 0o600);
}

/** The entry as it's saved, or why it can't be. */
function checked(e: Partial<ServerEntry>): ServerEntry {
    const name = String(e.name ?? "");
    if (!NAME.test(name)) throw new ServerError("A server's name is lowercase letters, digits and dashes, up to 40 (like build-box).");
    const destination = String(e.destination ?? "");
    if (!DESTINATION.test(destination)) throw new ServerError(`${JSON.stringify(destination)} isn't an SSH destination. Use user@host, or a Host from your SSH config.`);
    const out: ServerEntry = { name, destination, addedAt: typeof e.addedAt === "string" ? e.addedAt : new Date().toISOString() };
    if (e.port !== undefined) {
        if (!Number.isInteger(e.port) || e.port < 1 || e.port > 65535) throw new ServerError("The port must be a number from 1 to 65535.");
        out.port = e.port;
    }
    if (e.identityFile !== undefined) {
        const f = String(e.identityFile);
        if (!f || /[\0\n\r]/.test(f)) throw new ServerError("That isn't a key file's path.");
        // Not as typed: a path from the folder it was added in would only work from there.
        out.identityFile = f === "~" || f.startsWith("~/") || isAbsolute(f) ? f : resolve(f);
    }
    if (e.knownHostsFile !== undefined) {
        const f = String(e.knownHostsFile);
        if (!isAbsolute(f) || /[\0\n\r]/.test(f)) throw new ServerError("That isn't a known-hosts file's path.");
        out.knownHostsFile = f;
    }
    if (e.cloud !== undefined) out.cloud = checkedCloud(e.cloud);
    if (typeof e.sync === "boolean") out.sync = e.sync;
    if (e.takeBack === true) out.takeBack = true;
    // Saved by an earlier build of this branch: key sync was the only switch.
    else if ((e as { syncSecrets?: unknown }).syncSecrets === true) out.sync = true;
    return out;
}

const LINE = /^[^\0-\x1f\x7f]{1,80}$/;
/** One word of a command: nothing a shell would act on, though none reads it. */
const WORD = /^[A-Za-z0-9_@%+=:,./-]{1,200}$/;

/** A rented machine's details as they're saved, or why they can't be. Words for people are one short line each. */
export function checkedCloud(c: unknown): ServerCloud {
    const x = (c && typeof c === "object" ? c : {}) as Record<string, unknown>;
    const line = (v: unknown, what: string) => {
        if (typeof v !== "string" || !LINE.test(v.trim())) throw new ServerError(`${what} must be one short line.`);
        return v.trim();
    };
    const out: ServerCloud = { provider: line(x.provider, "The provider") };
    if (x.where !== undefined) out.where = line(x.where, "Where it runs");
    if (x.cost !== undefined) out.cost = line(x.cost, "The cost");
    if (x.teardown !== undefined) {
        const list = Array.isArray(x.teardown) ? x.teardown : [];
        if (!list.length || list.length > 8 || !list.every((cmd) => Array.isArray(cmd) && cmd.length > 0 && cmd.length <= 40 && cmd.every((w) => typeof w === "string" && WORD.test(w)) && !String(cmd[0]).includes("/"))) throw new ServerError("Each teardown command is plain words starting with the provider CLI's name: no quotes, pipes or paths to a program.");
        out.teardown = list.map((cmd: string[]) => [...cmd]);
    }
    return out;
}

export function listServers(): ServerEntry[] {
    return read().servers ?? [];
}

export function getServer(name: string): ServerEntry | undefined {
    return listServers().find((s) => s.name === name);
}

export function requireServer(name: string): ServerEntry {
    const s = getServer(name);
    if (s) return s;
    const known = listServers().map((x) => x.name);
    throw new ServerError(known.length ? `No server named ${name}. You have: ${known.join(", ")}.` : `No server named ${name}. Add one with: cavvy servers add <name> <user@host>`);
}

/** An address with its port in it (`user@host:2222`, `ssh://user@host:2222`), as ssh takes the two. One given apart wins. */
function withPort(e: { destination: string; port?: number }): { destination: string; port?: number } {
    const m = /^(?:ssh:\/\/)?((?:[^@/\s]+@)?[^@:/\s]+)(?::(\d{1,5}))?\/?$/.exec(e.destination);
    return m ? { destination: m[1]!, port: e.port ?? (m[2] ? Number(m[2]) : undefined) } : { destination: e.destination, port: e.port };
}

/** What `add` would save, checked, without saving it (the connection is tried first). */
export function draftServer(e: { name: string; destination: string; port?: number; identityFile?: string; knownHostsFile?: string; cloud?: ServerCloud; sync?: boolean }): ServerEntry {
    const entry = checked({ ...e, ...withPort(e) });
    if (getServer(entry.name)) throw new ServerError(`There's already a server named ${entry.name}.`);
    return entry;
}

/**
 * Calls `changed` when a server is added to the list or taken off it by another Cavvy on this machine (`cavvy servers`
 * in a terminal). `seen`: the list as it is now is known, this Cavvy having changed it.
 */
export function watchServerNames(changed: () => void, debounceMs = 150): { seen(): void; stop(): void } {
    const names = () => {
        try {
            return listServers().map((s) => s.name).sort().join("\n");
        } catch {
            return undefined; // half written, or broken by hand: not a change
        }
    };
    let last = names();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
        timer = undefined;
        const now = names();
        if (now === undefined || now === last) return;
        last = now;
        changed();
    };
    let watcher: ReturnType<typeof watch> | undefined;
    try {
        ensureDir(cavvyHome());
        const file = basename(serversFile());
        // A save renames a temp file over it, which may be reported under either name.
        watcher = watch(cavvyHome(), { persistent: false }, (_e, name) => {
            if (name && !String(name).includes(file)) return;
            clearTimeout(timer);
            timer = setTimeout(look, debounceMs);
        });
        watcher.on("error", () => undefined);
    } catch {
        // Can't be watched here: seen the next time a window asks.
    }
    return {
        seen: () => void (last = names() ?? last),
        stop() {
            clearTimeout(timer);
            watcher?.close();
        },
    };
}

/** Turns `name`'s sync with this machine on or off (ServerEntry.sync). */
export function setServerSync(name: string, on: boolean): ServerEntry {
    return saveServer({ ...requireServer(name), sync: on });
}

/** Saves it. An entry of that name is replaced (putting a removed one back is the same call). */
export function saveServer(e: ServerEntry): ServerEntry {
    const entry = checked(e);
    const data = read();
    data.servers = [...(data.servers ?? []).filter((s) => s.name !== entry.name), entry];
    write(data);
    return entry;
}

/** Takes it off the list and hands it back, so the caller can undo. */
export function removeServer(name: string): ServerEntry {
    const entry = requireServer(name);
    const data = read();
    data.servers = (data.servers ?? []).filter((s) => s.name !== name);
    write(data);
    return entry;
}

export interface Desktop {
    id: string;
    /** What a server shows for this machine. */
    label: string;
}

function savedDesktopId(): string | undefined {
    try {
        const id = readFileSync(desktopIdFile(), "utf-8").trim();
        return /^[0-9a-f]{32}$/.test(id) ? id : undefined;
    } catch {
        return undefined;
    }
}

/**
 * This machine's id: made once, by whichever process asks first. Two that ask at the same moment end with the
 * same one: each writes its own beside the file, and only the first gets to give it the file's name.
 */
function desktopId(): string {
    const had = savedDesktopId();
    if (had) return had;
    const file = desktopIdFile();
    ensureDir(cavvyHome());
    const mine = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`;
    const made = `${randomBytes(16).toString("hex")}\n`;
    writeFileSync(mine, made, { mode: 0o600 });
    try {
        linkSync(mine, file);
    } catch (e) {
        // EEXIST: another process got there first, or the file is there and isn't an id (said below). Anything else:
        // a disk that has no links (FAT, some network shares), where the file is made in one step instead, which
        // still lets only the first one make it.
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") {
            try {
                writeFileSync(file, made, { mode: 0o600, flag: "wx" });
            } catch {
                // there already
            }
        }
    } finally {
        rmSync(mine, { force: true });
    }
    // Made in one step, it can be seen for a moment before it's written.
    let id = savedDesktopId();
    for (let i = 0; !id && i < 5; i++) {
        Bun.sleepSync(20);
        id = savedDesktopId();
    }
    if (!id) throw new ServerError(`${file} doesn't hold this machine's id. Delete it.`);
    return id;
}

/** This machine as servers know it. The id is made once and kept. */
export function thisDesktop(): Desktop {
    const id = desktopId();
    return {
        id,
        label:
            hostname()
                .replace(/\.local$/, "")
                .replace(/[^\w .-]/g, "")
                .slice(0, 60) || "desktop",
    };
}
