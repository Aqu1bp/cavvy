// What this machine keeps for its phones: its own key (who it is to them) and the phones it lets in, by theirs.
//
// In `<home>/server/link`, beside what a server keeps for the machines that sign in to it: agents are asked about, or
// kept out of, that whole folder (src/permissions/sensitive-paths.ts). A phone's id is its public key, so the list holds
// no secret; the key does.

import { randomBytes } from "crypto";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { holdSession, letGo, SessionInUseError } from "../agent/session-lock";
import { cavvyHome, ensureDir } from "../config/paths";
import { writeJson } from "../config/settings";

const dir = () => join(cavvyHome(), "server", "link");
const keyFile = () => join(dir(), "key");
const phonesFile = () => join(dir(), "phones.json");
const removedFile = () => join(dir(), "removed.json");

export interface Phone {
    /** Its public key, 64 hex digits. */
    id: string;
    name: string;
    addedAt: number;
    /** When it last connected. */
    seenAt?: number;
    /** On a server: the user's computers that had it let in, each with when it was paired there. It's let in as long as one has it. */
    by?: Record<string, number>;
    /** Paired with this machine's own code (as every phone without `by` was): let in whatever those computers do. */
    here?: true;
}

export const PHONE_ID = /^[0-9a-f]{64}$/;
/** Phones let in at once. */
export const MAX_PHONES = 32;

function folder(): string {
    const d = ensureDir(dir());
    chmodSync(join(cavvyHome(), "server"), 0o700);
    chmodSync(d, 0o700);
    return d;
}

/** This machine's key, made the first time. One that can't be read isn't replaced: every phone would have to be paired again. */
export function machineKey(): Uint8Array {
    if (existsSync(keyFile())) {
        const text = readFileSync(keyFile(), "utf-8").trim();
        if (!/^[0-9a-f]{64}$/.test(text)) throw new Error(`${keyFile()} isn't a key. Delete it and pair your phone again.`);
        return new Uint8Array(Buffer.from(text, "hex"));
    }
    folder();
    const key = randomBytes(32);
    writeFileSync(keyFile(), key.toString("hex") + "\n", { mode: 0o600, flag: "wx" });
    return new Uint8Array(key);
}

const claim = () => join(dir(), "endpoint");
/** This process answers this machine's phones, or throws: another Cavvy here does. */
export function claimKey() {
    folder();
    try {
        holdSession(claim());
    } catch (e) {
        if (e instanceof SessionInUseError) throw new Error("Another Cavvy open on this machine has its phones. Close that one first.");
        throw new Error(`Couldn't take ${claim()}.lock, which keeps two Cavvys from having this machine's phones at once.`);
    }
}
export const releaseKey = () => letGo(claim());

/** A name a phone gave itself, as it's shown: one line, not too long. */
export const phoneName = (v: unknown): string =>
    (typeof v === "string" ? v : "")
        .replace(/[\p{C}\p{Zl}\p{Zp}]/gu, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 60) || "iPhone";

/** By computer, when a phone was paired with it. */
function stamps(v: unknown): Record<string, number> | undefined {
    const rows = v && typeof v === "object" ? Object.entries(v).filter((r): r is [string, number] => MACHINE.test(r[0]) && typeof r[1] === "number") : [];
    return rows.length ? Object.fromEntries(rows) : undefined;
}
const MACHINE = /^[0-9a-f]{32}$/;

export function readPhones(): Phone[] {
    let rows: unknown;
    try {
        rows = JSON.parse(readFileSync(phonesFile(), "utf-8"));
    } catch {
        // None yet, or a file that can't be read: nobody is let in by it.
        return [];
    }
    if (!Array.isArray(rows)) return [];
    const out: Phone[] = [];
    for (const r of rows as Partial<Phone>[]) {
        if (typeof r?.id !== "string" || !PHONE_ID.test(r.id) || typeof r.addedAt !== "number" || out.some((p) => p.id === r.id)) continue;
        const by = stamps(r.by);
        out.push({ id: r.id, name: phoneName(r.name), addedAt: r.addedAt, ...(typeof r.seenAt === "number" ? { seenAt: r.seenAt } : {}), ...(by ? { by } : {}), ...(r.here === true ? { here: true } : {}) });
    }
    return out.slice(0, MAX_PHONES);
}

export function writePhones(phones: Phone[]) {
    folder();
    writeJson(phonesFile(), phones, 0o600);
}

/** What's left once the user's computer `machine` is signed out of this server: a phone only it had let in goes with it. */
export function without(phones: Phone[], machine: string): Phone[] {
    return phones.flatMap((p) => {
        if (p.by?.[machine] === undefined) return [p];
        const { [machine]: _, ...by } = p.by;
        const { by: __, ...rest } = p;
        return Object.keys(by).length ? [{ ...rest, by }] : p.here ? [rest] : [];
    });
}

/** Phones removed here that a computer had let in: that same pairing there doesn't let one in again, however long ago. */
function readRemoved(): Map<string, Record<string, number>> {
    try {
        const v = JSON.parse(readFileSync(removedFile(), "utf-8")) as Record<string, unknown>;
        return new Map(Object.entries(v).flatMap(([id, by]) => (PHONE_ID.test(id) && stamps(by) ? [[id, stamps(by)!] as const] : [])));
    } catch (e) {
        // One that can't be read isn't taken for none: who's in it would be let in again.
        if (!existsSync(removedFile())) return new Map();
        throw new Error(`${removedFile()} can't be read: ${(e as Error).message}`);
    }
}
export const wasRemoved = (id: string, machine: string, pairedAt: number) => readRemoved().get(id)?.[machine] === pairedAt;
export function noteRemoved(phone: Phone) {
    if (!phone.by) return;
    const all = readRemoved();
    all.set(phone.id, { ...all.get(phone.id), ...phone.by });
    folder();
    writeJson(removedFile(), Object.fromEntries(all), 0o600);
}
