// Client-independent facts about a server. Changes still go through the manager's checks.
import type { McpServerInfo } from "./info";

type Offers = Pick<McpServerInfo, "tools" | "resources" | "prompts">;

/** A template offers a resource too. Omit optional counts at zero, as on the session wire. */
export function offerCounts(s: { tools: readonly unknown[]; resources?: readonly unknown[]; templates?: readonly unknown[]; prompts?: readonly unknown[] }): Offers {
    const resources = (s.resources?.length ?? 0) + (s.templates?.length ?? 0);
    const prompts = s.prompts?.length;
    return { tools: s.tools.length, ...(resources ? { resources } : {}), ...(prompts ? { prompts } : {}) };
}

export function offers(s: Offers, hints = false): string {
    const count = (n: number, name: string) => `${n} ${name}${n === 1 ? "" : "s"}`;
    const parts = [count(s.tools, "tool")];
    if (s.resources) parts.push(count(s.resources, "resource") + (hints ? " (attach with @)" : ""));
    if (s.prompts) parts.push(count(s.prompts, "prompt") + (hints ? " (run as /mcp__…)" : ""));
    return parts.join(" · ");
}

export const transportName = (t: McpServerInfo["transport"]) => t === "stdio" ? "stdio" : t === "sse" ? "SSE" : t === "ws" ? "WebSocket" : "Streamable HTTP";

/** Which actions the description allows. A client also checks folder trust before approving. */
export function mcpChoices(s: McpServerInfo) {
    const state = s.source === "project" ? s.approval?.state : undefined;
    const review = state === "needs-approval" || state === "rejected";
    return {
        review,
        approve: review && !s.partial && !s.disabledInFile && Boolean(s.fingerprint),
        reject: state === "needs-approval" || state === "approved",
        revoke: state === "approved" && !s.approval?.viaAll,
        signin: s.status === "needs-auth",
        signout: s.transport !== "stdio" && Boolean(s.signedIn),
        reconnect: s.status === "connected" || s.status === "failed",
    };
}
