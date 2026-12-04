// The phone's window key, which its connections present (a "window.<32 hex>" subprotocol, as a desktop window's do).
// A machine keeps a window's terminals for its key, not for the connection that opened them
// (src/server/terminals.ts): a connection that drops and comes back, as the phone's do whenever it goes to the
// background, finds them still running and attaches to them again. Kept across launches.

import { readJson, writeJson } from "./persist";

const STORE = "window-key";
const isKey = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{32}$/.test(v);

let key: string | undefined;

export function windowKey(): string {
    if (key) return key;
    const saved = readJson<unknown>(STORE, undefined);
    if (isKey(saved)) return (key = saved);
    key = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
    writeJson(STORE, key, true);
    return key;
}
