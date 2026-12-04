// What the phone keeps between launches. Secrets (the Mac's sign-in) go in the
// Keychain / Keystore; the rest (which machines, the last list seen) in a
// small key-value file, read synchronously at launch so the list shows at once.

import * as SecureStore from "expo-secure-store";
import { Storage } from "expo-sqlite/kv-store";

export function readJson<T>(key: string, fallback: T): T {
    try {
        const raw = Storage.getItemSync(key);
        return raw ? (JSON.parse(raw) as T) : fallback;
    } catch {
        return fallback;
    }
}

let pending = new Map<string, unknown>();
let flushTimer: ReturnType<typeof setTimeout> | undefined;

/** Written a moment later, with whatever else changed meanwhile: a list that changes often isn't written each time. */
export function writeJson(key: string, value: unknown, now = false) {
    pending.set(key, value);
    if (now) return flush();
    if (!flushTimer) flushTimer = setTimeout(flush, 800);
}

export function flush() {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    const batch = pending;
    pending = new Map();
    for (const [k, v] of batch) {
        try {
            if (v === undefined) Storage.removeItemSync(k);
            else Storage.setItemSync(k, JSON.stringify(v));
        } catch (e) {
            console.warn("couldn't save", k, (e as Error).message);
        }
    }
}

const SECRET_OPTS = { keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY };

/** The Keychain takes letters, digits, ".", "-" and "_" in a name: a machine's id ("mac:…") is written with "_". */
const named = (key: string) => key.replace(/[^A-Za-z0-9._-]/g, "_");

export const secrets = {
    get: (key: string) => SecureStore.getItemAsync(named(key), SECRET_OPTS),
    set: (key: string, value: string) => SecureStore.setItemAsync(named(key), value, SECRET_OPTS),
    remove: (key: string) => SecureStore.deleteItemAsync(named(key), SECRET_OPTS),
};
