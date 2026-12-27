import type { CompletionSource } from "../lib/completions";
import { app, awayMachine, connFor, handleFor, homeDraftKey, overLink, rpc, rpcFor } from "./app";

/** Capture the connection and cwd together. A project's path can be the
 * same on two machines. A side chat has files but no / or $ commands. */
export function completionSource(id?: string, aside?: string): CompletionSource | undefined {
    const on = id ?? aside;
    const s = handleFor(on)?.view.state;
    const cwd = on ? s?.cwd : app.homeCwd;
    if (!cwd || connFor(on) !== "open") return;
    const provider = s?.model?.provider;
    const mcp = s?.mcp ?? [];
    const key = [awayMachine(on) ?? "", on ?? homeDraftKey(), cwd, provider, ...mcp.map((m) => `${m.name}:${m.prompts ?? 0}`)].join("\0");
    const link = rpcFor(on);
    return {
        key, remote: overLink(on),
        commands: aside ? undefined : () => link.call("commands.list", { cwd, provider, home: !id }),
        files: (query) => link.call("fs.mentions", { cwd, query }),
        tasks: (query) => link.call("suggestions.find", { cwd, query }),
        // A server coming online needn't reset the list or the highlighted row.
        get resources() {
            if (id && handleFor(id)?.view.state.mcp?.some((m) => m.status === "connected" && m.resources))
                return (query: string) => rpc.call("session.mcpResources", { id, query });
        },
    };
}
