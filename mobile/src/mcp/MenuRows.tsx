// The session menu's rows for what the session itself holds: its MCP servers (saying how many need you, or failed),
// and the secrets you gave it, when it has any.

import type { SessionState } from "@shared/protocol";
import { Choice } from "../ui/Choice";
import { usePalette } from "../ui/theme";
import { KeyRound, Plug } from "../ui/icons";

export function McpChoices({ state, open }: { state?: SessionState; open: (pathname: string) => void }) {
    const p = usePalette();
    const servers = state?.mcp ?? [];
    const needs = servers.filter((m) => m.status === "needs-approval" || m.status === "needs-auth").length;
    const failed = servers.filter((m) => m.status === "failed").length;
    const secrets = state?.secrets.length ?? 0;
    return (
        <>
            <Choice
                label="MCP servers"
                detail={needs ? `${needs} need${needs === 1 ? "s" : ""} you` : failed ? `${failed} failed` : undefined}
                icon={<Plug size={20} color={p.fg2} />}
                onPress={() => open("/mcp")}
            />
            {secrets ? <Choice label="Secrets" count={secrets} icon={<KeyRound size={20} color={p.fg2} />} onPress={() => open("/secrets")} /> : null}
        </>
    );
}
