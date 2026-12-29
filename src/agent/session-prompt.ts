import type { McpManager } from "../mcp/manager";
import type { Session } from "./session";
import { buildSystemPrompt, type SystemPromptOptions } from "./system-prompt";

type Context = Pick<SystemPromptOptions, "cwd" | "model" | "projectFiles" | "signal"> & { mcp: McpManager };

/** Only the servers' instructions go into the saved prompt. The agent adds
 * this run's --append-system-prompt to each request. */
export function buildSessionPrompt({ cwd, model, projectFiles, signal, mcp }: Context) {
    return buildSystemPrompt({ cwd, model, projectFiles, signal, append: mcp.instructions() || undefined });
}

/** Interactive sessions give servers a moment to connect on the first send.
 * An interrupted turn leaves the next send free to take a fresh snapshot. */
export async function freezeSessionPrompt(o: Context & {
    session: Session;
    signal: AbortSignal;
    current(session: Session): boolean;
    connecting(waiting: boolean): void;
}) {
    const { session, signal } = o;
    const current = () => !signal.aborted && o.current(session) && !session.meta.system;
    if (!current()) return;
    const pending = () => [...o.mcp.servers.values()].some((s) => s.status === "connecting" || s.status === "pending");
    if (pending()) {
        o.connecting(true);
        try {
            const until = Date.now() + 5000;
            while (current() && pending() && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
        } finally {
            o.connecting(false);
        }
        if (!current()) return;
    }
    // Stop the turn immediately even when git is still winding down.
    let stop!: () => void;
    const stopped = new Promise<undefined>((r) => signal.addEventListener("abort", (stop = () => r(undefined)), { once: true }));
    try {
        const system = await Promise.race([buildSessionPrompt(o), stopped]);
        if (system !== undefined && current()) session.setSystem(system);
    } finally {
        signal.removeEventListener("abort", stop);
    }
}
