// A Start belongs to the task. Its card may be redrawn, or open in two places.
import { createSignal } from "solid-js";
import { createStore } from "solid-js/store";
import { SUGGEST_LIMITS } from "../../../src/agent/suggest-limits";
import type { SuggestionState } from "@shared/protocol";

const { staleClaimMs } = SUGGEST_LIMITS;
const [busy, setBusy] = createStore<Record<string, boolean>>({});
const attempts = new Map<string, { timer?: ReturnType<typeof setTimeout> }>();
const seen = new Map<string, { at: number; expired: () => boolean; timer: ReturnType<typeof setTimeout> }>();

/** A remote claim gets a minute from when we see it. Its timestamp identifies
 * the claim, but the machine's clock may be ahead of ours. */
export function startingTask(key: string, s: SuggestionState): boolean {
    if (s.state === "starting") {
        const at = s.claimedAt ?? 0;
        let claim = seen.get(key);
        if (claim?.at !== at) {
            if (claim) clearTimeout(claim.timer);
            const [expired, expire] = createSignal(false);
            claim = { at, expired, timer: setTimeout(() => expire(true), staleClaimMs) };
            seen.set(key, claim);
        }
        if (!claim.expired()) return true;
    }
    // Retaking an expired claim is itself a new Start.
    return Boolean(busy[key]);
}

/** A change of destination also cancels any retry offered after trusting the folder. */
export function forgetStart(key: string) {
    clearTimeout(attempts.get(key)?.timer);
    attempts.delete(key);
    setBusy(key, false);
}

export function beginStart(key: string, s: SuggestionState) {
    if ((s.state !== "pending" && s.state !== "starting") || startingTask(key, s)) return;
    const attempt: { timer?: ReturnType<typeof setTimeout> } = {};
    const alive = () => attempts.get(key) === attempt;
    // A claim that arrives after we gave up must be returned before starting anything.
    attempt.timer = setTimeout(() => alive() && forgetStart(key), staleClaimMs);
    attempts.set(key, attempt);
    setBusy(key, true);
    const finish = () => {
        clearTimeout(attempt.timer);
        if (alive()) setBusy(key, false);
    };
    const claimed = () => {
        // Once requested on the target, the task may already exist. Allow a retry
        // after a minute, but accept a late result until another Start replaces it.
        clearTimeout(attempt.timer);
        attempt.timer = setTimeout(finish, staleClaimMs);
    };
    return { alive, claimed, finish };
}
