// The same order on screen, in a running agent and after a restart. No disk or client dependencies.
import type { FollowUpMode } from "../server/protocol";

export type FollowUp = FollowUpMode;
export const FOLLOW_UPS: readonly FollowUp[] = ["steer", "queue"];
export const isFollowUp = (v: unknown): v is FollowUp => FOLLOW_UPS.includes(v as FollowUp);
export const otherFollowUp = (mode: FollowUp): FollowUp => mode === "steer" ? "queue" : "steer";

/** A send during a turn steers by default. A backend without steering queues even on the opposite key. */
export function followUpFor(setting: unknown, opposite = false, steers = true): FollowUp {
    if (!steers) return "queue";
    const mode = setting === "queue" ? "queue" : "steer";
    return opposite ? otherFollowUp(mode) : mode;
}

/** A single step from a message still in the list. No move past either end. */
export function stepTarget(from: number, direction: "up" | "down", length: number): number | undefined {
    if (!Number.isInteger(from) || from < 0 || from >= length) return undefined;
    const to = direction === "up" ? from - 1 : from + 1;
    return to < 0 || to >= length ? undefined : to;
}

/** Move an item in place. Look up its current position by id or draft identity before calling. */
export function moveInQueue<T>(queue: T[], from: number, to: number): boolean {
    if (!Number.isInteger(from) || from < 0 || from >= queue.length || !Number.isFinite(to)) return false;
    const [item] = queue.splice(from, 1);
    queue.splice(Math.max(0, Math.min(queue.length, Math.trunc(to))), 0, item!);
    return true;
}
