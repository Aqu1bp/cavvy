import type { Admitted } from "./agent";

/**
 * Queued messages about to join the running turn, each put to its own UserPromptSubmit hooks (`admit`) while it stays
 * queued: those that go, with what their hooks added, and those a hook blocked. Undefined once the turn is stopping:
 * none goes, and they're still queued.
 */
export async function admitEach<T>(take: readonly T[], admit: (x: T) => Promise<Admitted>): Promise<{ admitted: Map<T, Admitted>; blocked: T[] } | undefined> {
    const admitted = new Map<T, Admitted>();
    const blocked: T[] = [];
    for (const x of take) {
        const a = await admit(x);
        if (a.admission === "stopped") return undefined;
        if (a.admission === "blocked") blocked.push(x);
        else admitted.set(x, a);
    }
    return { admitted, blocked };
}
