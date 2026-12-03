// Which sessions finished since you last looked at them on this phone: the blue
// dot in the list. The desktop's rule (gui/src/state/app.ts isUnread): a session
// moved more than a moment after you last saw it, and isn't working now. The
// first time the phone hears of a session it counts as seen, so a fresh install
// (or a newly paired Mac) doesn't light up the whole list.

import type { SessionSummary } from "@shared/protocol";
import { readJson, writeJson } from "./persist";
import { Store } from "./store";

/** When you last saw each session, by its key (machine id, then session id). */
export const seen = new Store<Record<string, number>>(readJson("seen", {}));
seen.subscribe(() => writeJson("seen", seen.get()));

/** The session open on screen: never unread while you look at it. */
let looking: string | undefined;

export function markSeen(key: string, at = Date.now()) {
    seen.set((all) => ({ ...all, [key]: Math.max(all[key] ?? 0, at) }));
}

/** The session open on screen, if one is. */
export const lookingAt = () => looking;

export function lookAt(key: string | undefined) {
    if (looking) markSeen(looking);
    looking = key;
    if (key) markSeen(key);
}

/** Sessions the phone hasn't heard of: seen as they are. `keys` match `list`. */
export function seeNew(list: readonly SessionSummary[], keys: readonly string[]) {
    const all = seen.get();
    const fresh = keys.filter((k) => all[k] === undefined);
    if (!fresh.length) return;
    seen.set((now) => {
        const next = { ...now };
        list.forEach((s, i) => {
            if (next[keys[i]!] === undefined) next[keys[i]!] = s.updatedAt;
        });
        return next;
    });
}

export function isUnread(key: string, s: Pick<SessionSummary, "status" | "updatedAt">, all = seen.get()): boolean {
    if (key === looking || s.status === "running") return false;
    const at = all[key];
    return at !== undefined && s.updatedAt > at + 1500;
}

/**
 * Sessions the list had working (or waiting on you) that come back stopped: the machine was stopped or died while
 * they worked, and started again. News, as a turn that ended while you were elsewhere is, even when nothing was
 * written since you last looked (the row says "Stopped"). As the desktop's noteStopped. `keys` match `next`.
 */
export function noteStopped(before: readonly SessionSummary[], next: readonly SessionSummary[], keys: readonly string[]) {
    let was: Map<string, SessionSummary> | undefined;
    let lower: Record<string, number> | undefined;
    const all = seen.get();
    next.forEach((s, i) => {
        const key = keys[i]!;
        if (!s.stopped || s.status !== "idle" || key === looking) return;
        was ??= new Map(before.map((x) => [x.id, x]));
        const b = was.get(s.id);
        if (b?.status !== "running" && b?.status !== "waiting") return;
        const at = all[key];
        if (at === undefined || s.updatedAt <= at + 1500) (lower ??= {})[key] = s.updatedAt - 1501;
    });
    if (lower) seen.set((now) => ({ ...now, ...lower }));
}
