// A session's MCP servers: what each runs, whether it's approved, and signing in to one (gui/src/components/McpDialog.tsx).
// Also what its mode and its context say.

import type { McpServerInfo, PermissionModeId } from "@shared/protocol";
import { offers, transportName } from "../../../../src/mcp/presentation";
import { statusLabel } from "../../../../gui/src/lib/mcp";
import { mcpPanel, type McpAction } from "../../../../gui/src/state/mcp";
import { contextView } from "../../../../gui/src/lib/context";
import { awayMachine, handleFor, homeSettings, homeShownMode } from "../../../../gui/src/state/app";
import { act } from "../act";
import { page, type Do, type PageRow, type Section } from "../page";
import { short } from "../paths";
import { openExternal } from "../platform";
import { homeProvider, modeView } from "./session";
import { nameOn } from "./sessions";

let pageId = 0;
function serversOf(id: string, focus?: string) {
    const panel = mcpPanel(() => ({ focus }), () => id, { begin: () => ({ show: openExternal }) });
    const key = ++pageId;
    const refresh: Do = [`mcp.refresh:${key}`];
    const action = `mcp.action:${key}`;
    act({
        [refresh[0]]: panel.refresh,
        [action]: (p) => panel.run(p.what, p.key),
    });
    return { ...panel, refresh, action };
}
const tone = (s: McpServerInfo): PageRow["tone"] => { const t = statusLabel(s).tone; return t === "err" ? "danger" : t === "warn" ? "warning" : undefined; };

page<{ id: string; focus?: string }>("mcp", ({ id }) => {
    const l = serversOf(id);
    return () => ({
        title: "MCP servers", refresh: l.refresh, sub: handleFor(id)?.view.state.projectName, loading: !l.list() && !l.error(), error: l.error(), empty: "No MCP servers. Add one with cavvy mcp add or in .mcp.json.",
        sections: !l.list()?.servers.length ? [] : [
            !l.list()!.trusted && { rows: [{ k: "note", id: "untrusted", label: "This folder isn't trusted, so its .mcp.json servers are off.", tone: "warning" }] },
            { foot: l.list()!.omitted ? `${l.list()!.omitted} more servers aren't listed.` : undefined, rows: l.servers().map((s): PageRow => ({ k: "row", id: s.name, label: s.label, detail: s.source === "project" ? ".mcp.json" : "Settings", value: statusLabel(s).text, tone: tone(s), busy: s.status === "connecting" || s.status === "pending", go: ["mcp-server", { id, name: s.name }] })) },
        ],
    });
});

page<{ id: string; name: string }>("mcp-server", ({ id, name }) => {
    const l = serversOf(id, name);
    const facts = (s: McpServerInfo): Section => {
        const row = (label: string, value: string | undefined, mono = true): PageRow | false => Boolean(value) && { k: mono ? "code" : "row", id: label, label, value };
        const names = (n?: string[]) => (n?.length ? `${n.join(", ")} · values not shown` : undefined);
        return {
            foot: [s.masked && "Values that look like secrets are masked.", s.hidden && "It contains invisible or control characters, shown as ⟨U+…⟩.", ...(s.cut ?? []).map((c) => `Cut to fit: ${c}.`)].filter(Boolean).join(" ") || undefined,
            rows: [
                ...(s.transport === "stdio" ? [row("Command", s.command), row("Arguments", s.args?.join("\n")), row("Runs in", s.cwd && short(s.cwd)), row("Environment", names(s.envNames))] : [row("Address", s.url), row("Headers", names(s.headerNames))]),
                row("Transport", `${transportName(s.transport)} on ${nameOn(awayMachine(id)) ?? "that machine"}`, false),
                s.status === "connected" && row("Offers", offers(s), false),
                row("Declared in", s.declaredIn ? short(s.declaredIn) : "Your settings", false),
            ],
        };
    };
    return () => {
        const card = l.card();
        const error = l.error() ?? l.detailError();
        if (!card) {
            const missing = l.list() && !l.list()!.servers.some((s) => s.name === name);
            return { title: name, sections: [], refresh: l.refresh, loading: !missing && !error, error, empty: "Not there any more." };
        }
        const { server: s, list, choices, link, key } = card;
        const state = s.approval?.state;
        const asks = choices.review;
        const go = (what: McpAction, label: string, tone?: "danger", disabled = false): PageRow => ({
            k: "button", id: what, label, tone, off: l.busy() || disabled, busy: l.busy() && (what === "approve" || what === "signin"), do: [l.action, { what, key }],
        });
        const auth = choices.signin;
        return {
            title: s.label, sub: statusLabel(s).text, refresh: l.refresh,
            sections: [
                {
                    rows: [
                        asks && state === "needs-approval" && { k: "note", id: "meaning", tone: "warning", label: `${s.approval?.reason === "changed" ? "What it runs changed since you approved it. " : ""}MCP servers run with your permissions.` },
                        Boolean(s.why) && { k: "note", id: "why", tone: "warning", label: s.why },
                        auth && { k: "note", id: "auth", tone: "warning", label: "This server needs you to sign in." },
                        Boolean(s.error) && !auth && { k: "note", id: "error", tone: "danger", mono: true, label: s.error },
                    ],
                },
                facts(s),
                { foot: [asks ? list.meaning : undefined, s.approval?.viaAll && "Your settings approve every .mcp.json server, whatever it runs.", s.disabledInFile && "Turned off in .mcp.json."].filter(Boolean).join(" ") || undefined, rows: [] },
                {
                    rows: asks
                        ? [
                            list.userTrusted ? go("approve", "Approve and connect", undefined, !choices.approve || !list.trusted) : go("trust", "Trust this folder…", undefined, !list.trusted),
                            choices.reject && go("reject", "Reject", "danger"),
                        ]
                        : [
                            auth && go("signin", link ? "Sign in again…" : "Sign in…"),
                            auth && Boolean(link) && go("link", "Open the sign-in page"),
                            choices.reconnect && go("reconnect", "Reconnect"),
                            choices.signout && go("signout", "Sign out"),
                            choices.revoke && go("revoke", "Revoke approval"),
                            choices.reject && go("reject", "Reject", "danger"),
                        ],
                },
            ],
        };
    };
});

page<{ id?: string }>("modes", ({ id }) => () => {
    const s = handleFor(id)?.view.state;
    const m = modeView((id ? s?.mode : (homeShownMode() ?? homeSettings().defaultMode)) ?? "default", Boolean(id ? s?.bypassAllowed : homeSettings().allowBypass), id ? s?.model?.provider : homeProvider());
    return { title: "Permission mode", sections: [{ rows: m.all.map((x) => ({ k: "row", id: x.id, label: x.name, detail: x.detail, on: x.id === m.id, off: x.off, do: ["mode", { id, mode: x.id }], closes: true })) }] };
});

page<{ id: string }>("context", ({ id }) => () => {
    const s = handleFor(id)?.view.state;
    const v = contextView(s, true);
    const busy = !s || Boolean(s.busy && !s.activity?.idle);
    return {
        title: "Context",
        sections: [{ foot: s && busy ? "Available when the reply finishes" : undefined, rows: [{ k: "meter", id: "context", label: s ? v.line : "Send a message first", pct: v.pct === undefined ? undefined : Math.min(1, v.pct), tone: (v.pct ?? 0) >= 0.85 ? "danger" : (v.pct ?? 0) >= 0.7 ? "warning" : undefined }, { k: "button", id: "compact", label: "Compact now", off: busy, do: ["compact", { id }], closes: true }] }],
    };
});
