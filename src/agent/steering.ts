// A steer joins a running turn. Both hosts keep ownership of the original drafts until they're taken.
import type { Admitted } from "./agent";
import type { FollowUp } from "./queue-store";

/** A CLI takes attachments one message at a time. Nothing passes a message on its way to that CLI. */
export function steeringBatch<T extends { mode: FollowUp; held?: boolean; sending?: boolean }>(
    queue: readonly T[], canJoin: (item: T) => boolean, alone?: (item: T) => boolean,
): T[] {
    const take: T[] = [];
    for (const item of queue) {
        if (alone && item.sending) break;
        if (item.mode !== "steer" || item.held || item.sending || !canJoin(item)) continue;
        if (alone?.(item)) return take.length ? take : [item];
        take.push(item);
    }
    return take;
}

interface Host<T> {
    check(item: T): Promise<Admitted>;
    queued(): readonly T[];
    restore(blocked: T[]): void;
    ready(): T[];
    take(items: T[]): (string | Admitted)[];
}

/**
 * While UserPromptSubmit runs the user can still withdraw or hold a message. Stop leaves the batch alone.
 * After the last hook, restore refusals and take the remaining messages together, without yielding in between.
 * Match by draft identity, since two identical prompts can have different answers from their hooks.
 */
export async function admitSteers<T>(batch: T[], host: Host<T>): Promise<Admitted[]> {
    const blocked: T[] = [];
    const admitted = new Map<T, Admitted>();
    for (const item of batch) {
        const answer = await host.check(item);
        if (answer.admission === "stopped") return [];
        if (answer.admission === "blocked") blocked.push(item);
        else admitted.set(item, answer);
    }
    if (blocked.length) {
        const queued = new Set(host.queued());
        const back = blocked.filter((item) => queued.has(item));
        if (back.length) host.restore(back);
    }
    const ready = new Set(host.ready());
    const go = batch.filter((item) => admitted.has(item) && ready.has(item));
    if (!go.length) return [];
    return host.take(go).map((message, i) => {
        const answer = admitted.get(go[i]!)!;
        if (typeof message === "string") return answer;
        // A host can add attachments and task text. Keep the hook's context first.
        const context = [answer.context, message.context].filter(Boolean).join("\n\n") || undefined;
        return { ...answer, ...message, context };
    });
}
