import { validWindowKey } from "../../../src/server/socket-wire";

export const MACHINE_KEY = "cavvy.machine";
const WINDOW_KEY = "cavvy.window";

/** One secret per window. If storage is unavailable, keep the same key for this run. */
export function createWindowKey(storage: () => Pick<Storage, "getItem" | "setItem">) {
    let key: string | undefined;
    return (): string => {
        if (key) return key;
        try {
            const kept = storage().getItem(WINDOW_KEY);
            if (kept && validWindowKey(kept)) return (key = kept);
        } catch {
            // Storage can be disabled.
        }
        key = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");
        try {
            storage().setItem(WINDOW_KEY, key);
        } catch {
            // The key still works until this window closes.
        }
        return key;
    };
}

/** A tag as a notification id (a 32-bit integer). */
export function tagId(tag: string): number {
    let h = 0;
    for (let i = 0; i < tag.length; i++) h = (Math.imul(h, 31) + tag.charCodeAt(i)) | 0;
    return h;
}
