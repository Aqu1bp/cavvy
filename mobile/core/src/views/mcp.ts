// A session's MCP servers: what each runs, whether it's approved, and signing in to one (gui/src/components/McpDialog.tsx).
// Also what its mode and its context say.

import { createEffect, createMemo, createSignal, on } from "solid-js";
import type { McpListInfo, McpServerInfo, PermissionModeId } from "@shared/protocol";
import { plural } from "@words/format";
import { mergeMcpStatus, statusLabel } from "../../../../gui/src/lib/mcp";
import { contextView } from "../../../../gui/src/lib/context";
import { awayMachine, requestTrust, rpc, rpcFor } from "../../../../gui/src/state/app";
import { handleFor } from "../../../../gui/src/state/handles";
import { homeSettings } from "../../../../gui/src/state/machines";
import { homeShownMode } from "../../../../gui/src/state/home";
import { reportError, toast } from "../../../../gui/src/state/toasts";
import { sessionReadReady } from "../../../../gui/src/state/changes";
import { act } from "../act";
import { asked, page, type PageRow, type Section } from "../page";
import { short } from "../paths";
import { openExternal } from "../platform";
import { modeView } from "./session";
import { nameOn } from "./sessions";

function serversOf(id: string) {
    const list = asked<McpListInfo>(() => rpc.call("session.mcp", { id }));
    const h = () => handleFor(id);
    const shape = createMemo(() => `${h() && sessionReadReady(h()!)}${JSON.stringify((h()?.view.state.mcp ?? []).map((m) => [m.name, m.approval?.state, m.approval?.reason, m.status === "needs-auth"]))}`);
    createEffect(on(shape, () => void list.again(), { defer: true }));
    return { ...list, servers: () => (list.get()?.servers ?? []).map((s) => mergeMcpStatus(s, h()?.view.state.mcp.find((m) => m.name === s.name))) };
}
const tone = (s: McpServerInfo): PageRow["tone"] => { const t = statusLabel(s).tone; return t === "err" ? "danger" : t === "warn" ? "warning" : undefined; };

page<{ id: string; focus?: string }>("mcp", ({ id }) => {
    const l = serversOf(id);
    act({ "mcp.trust": () => requestTrust(handleFor(id)!.view.state.cwd, () => void l.again(), "mcp-approval", undefined, rpcFor(id), awayMachine(id)) });
    return () => ({
        title: "MCP servers", sub: handleFor(id)?.view.state.projectName, loading: !l.get() && !l.error(), error: l.error(), empty: "No MCP servers. Add one with cavvy mcp add or in .mcp.json.",
        sections: !l.get()?.servers.length ? [] : [
            !l.get()!.trusted && { rows: [{ k: "note", id: "untrusted", label: "This folder isn't trusted, so its .mcp.json servers are off.", tone: "warning" }] },
            { foot: l.get()!.omitted ? `${l.get()!.omitted} more servers aren't listed.` : undefined, rows: l.servers().map((s): PageRow => ({ k: "row", id: s.name, label: s.label, detail: s.source === "project" ? ".mcp.json" : "Settings", value: statusLabel(s).text, tone: tone(s), busy: s.status === "connecting" || s.status === "pending", go: ["mcp-server", { id, name: s.name }] })) },
        ],
    });
});

page<{ id: string; name: string }>("mcp-server", ({ id, name }) => {
    const l = serversOf(id);
    const whole = asked<McpServerInfo | undefined>(async () => (await rpc.call("session.mcp", { id, name })).servers[0]);
    createEffect(on(l.get, () => void whole.again(), { defer: true }));
    const [busy, setBusy] = createSignal(false);
    const [link, setLink] = createSignal<string>();
    const server = (): McpServerInfo | undefined => {
        const s = l.servers().find((x) => x.name === name);
        const f = whole.get();
        return s && (s.partial && f ? { ...f, status: s.status, tools: s.tools, error: s.error } : s);
    };
    const work = async (f: () => Promise<unknown>) => {
        if (busy()) return;
        setBusy(true);
        try {
            await f();
        } catch (e) {
            reportError(e);
            void l.again();
        } finally {
            setBusy(false);
        }
    };
    act({
        "mcp.approve": () => work(async () => {
            const s = server()!;
            const r = await rpc.call("session.mcpApprove", { id, name, fingerprint: s.fingerprint ?? "" });
            l.set(r.list);
            if (!r.approved) toast(`Not approved: ${s.label} changed. Review it again.`, "warn");
        }),
        "mcp.do": (p) => work(async () => l.set(await rpc.call(p.method as "session.mcpReject", { id, name }))),
        "mcp.signin": () => work(async () => {
            const { url } = await rpc.call("session.mcpSignIn", { id, name });
            if (!/^https?:\/\//i.test(url)) throw new Error("The sign-in link isn't a web page.");
            // Its page ends by calling a port on the machine it's for: this phone answers there and hands it on.
            const at = awayMachine(id);
            if (at) await rpc.call("servers.mcpCallback", { name: at, url });
            setLink(url);
            await openExternal(url);
        }),
        "mcp.trust": () => requestTrust(handleFor(id)!.view.state.cwd, () => void l.again(), "mcp-approval", undefined, rpcFor(id), awayMachine(id)),
        "mcp.link": () => openExternal(link()!),
    });
    const facts = (s: McpServerInfo): Section => {
        const row = (label: string, value: string | undefined, mono = true): PageRow | false => Boolean(value) && { k: mono ? "code" : "row", id: label, label, value };
        const names = (n?: string[]) => (n?.length ? `${n.join(", ")} · values not shown` : undefined);
        return {
            foot: [s.masked && "Values that look like secrets are masked.", s.hidden && "It contains invisible or control characters, shown as ⟨U+…⟩.", ...(s.cut ?? []).map((c) => `Cut to fit: ${c}.`)].filter(Boolean).join(" ") || undefined,
            rows: [
                ...(s.transport === "stdio" ? [row("Command", s.command), row("Arguments", s.args?.join("\n")), row("Runs in", s.cwd && short(s.cwd)), row("Environment", names(s.envNames))] : [row("Address", s.url), row("Headers", names(s.headerNames))]),
                row("Transport", `${s.transport === "stdio" ? "stdio" : s.transport === "sse" ? "SSE" : s.transport === "ws" ? "WebSocket" : "Streamable HTTP"} on ${nameOn(awayMachine(id)) ?? "that machine"}`, false),
                s.status === "connected" && row("Offers", [plural(s.tools, "tool"), s.resources ? plural(s.resources, "resource") : "", s.prompts ? plural(s.prompts, "prompt") : ""].filter(Boolean).join(", "), false),
                row("Declared in", s.declaredIn ? short(s.declaredIn) : "Your settings", false),
            ],
        };
    };
    return () => {
        const s = server();
        const list = l.get();
        if (!s || !list) return { title: name, sections: [], loading: !list && !l.error(), error: l.error(), empty: "Not there any more." };
        const state = s.approval?.state;
        const asks = s.source === "project" && (state === "needs-approval" || state === "rejected");
        const approved = s.source === "project" && state === "approved";
        const go = (id2: string, label: string, method: string, tone2?: "danger"): PageRow => ({ k: "button", id: id2, label, tone: tone2, off: busy(), do: ["mcp.do", { method }] });
        const auth = s.status === "needs-auth";
        return {
            title: s.label, sub: statusLabel(s).text, loading: s.partial && s.command === undefined && s.url === undefined && !whole.error(),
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
                        ? [list.userTrusted ? { k: "button", id: "approve", label: "Approve and connect", busy: busy(), off: busy() || !s.fingerprint || s.disabledInFile || !list.trusted, do: ["mcp.approve"] } : { k: "button", id: "trust", label: "Trust this folder…", off: busy() || !list.trusted, do: ["mcp.trust"] }, state === "needs-approval" && go("reject", "Reject", "session.mcpReject", "danger")]
                        : [auth && { k: "button", id: "signin", label: link() ? "Sign in again…" : "Sign in…", busy: busy(), do: ["mcp.signin"] }, auth && Boolean(link()) && { k: "button", id: "link", label: "Open the sign-in page", do: ["mcp.link"] }, (s.status === "failed" || s.status === "connected") && go("reconnect", "Reconnect", "session.mcpReconnect"), s.signedIn && go("signout", "Sign out", "session.mcpSignOut"), approved && !s.approval?.viaAll && go("revoke", "Revoke approval", "session.mcpRevoke"), approved && go("reject", "Reject", "session.mcpReject", "danger")],
                },
            ],
        };
    };
});

page<{ id?: string }>("modes", ({ id }) => () => {
    const s = handleFor(id)?.view.state;
    const m = modeView((id ? s?.mode : (homeShownMode() ?? homeSettings().defaultMode)) ?? "default", Boolean(id ? s?.bypassAllowed : homeSettings().allowBypass));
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
