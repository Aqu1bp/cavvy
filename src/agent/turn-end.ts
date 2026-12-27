export type TurnEndReason = "done" | "aborted" | "error" | "denied" | "max_turns" | "blocked";
export type NotifyKind = "done" | "permission" | "question" | "plan" | "error";

/** The terminal and server filter completed turns alike. Each client
 * decides whether the user is there to see the result already. */
export function turnNotice(reason: TurnEndReason | undefined) {
    if (!reason || reason === "aborted") return;
    return reason === "error" ? "error" : "done";
}

export function notificationDue(kind: NotifyKind, elapsedMs: number | undefined, afterMs: number): boolean {
    return kind !== "done" || (elapsedMs ?? 0) >= afterMs;
}
