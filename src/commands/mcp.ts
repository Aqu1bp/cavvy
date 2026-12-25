// /mcp: the servers, their approval, and what each offers.

import { paths } from "../config/paths";
import { localFolderOf } from "../config/shared-local";
import { trustedByUser } from "../config/trust";
import { McpApprovalError, approvalMeaning, maskConfigValues, visible } from "../mcp/approval";
import type { McpServerInfo } from "../mcp/info";
import { mayStart } from "../mcp/manager";
import { bold, padEnd, termCols, theme, truncate } from "../ui/ansi";
import type { App } from "../ui/app";
import type { SelectItem } from "../ui/components";
import { SelectDialog } from "../ui/dialogs";
import { displayPath } from "../util/files";
import { redact } from "../util/redact";
import { trustForApproval } from "./permissions";
import { confirm, heading, openInBrowser, withProgress } from "./shared";

/** The approval card, as lines: what will run, where it's declared, and what approving does. Same facts as the GUI's. */
export function mcpCardLines(app: App, info: McpServerInfo): string[] {
    const row = (label: string, value: string) => `${theme.muted(padEnd(label, 12))}${value}`;
    const out: string[] = [theme.warning("MCP servers run with your user permissions. Only approve servers you trust.")];
    if (info.why) out.push(theme.warning(info.why));
    out.push("");
    if (info.transport !== "stdio") {
        out.push(row("URL", `${info.url ?? ""}${info.transport !== "http" ? theme.muted(` (${info.transport === "sse" ? "SSE" : "WebSocket"})`) : ""}`));
        out.push(row("Headers", info.headerNames?.length ? `${info.headerNames.join(", ")} ${theme.muted("(values not shown)")}` : theme.muted("none")));
    } else {
        out.push(row("Command", info.command ?? ""));
        if (!info.args?.length) out.push(row("Arguments", theme.muted("none")));
        else info.args.forEach((a, i) => out.push(row(i ? "" : "Arguments", `${theme.muted(`${i + 1}.`)} ‹${a}›`)));
        out.push(row("Runs in", info.cwd ?? ""));
        out.push(row("Env", info.envNames?.length ? `${info.envNames.join(", ")} ${theme.muted("(values not shown)")}` : theme.muted("none")));
    }
    if (info.declaredIn) out.push(row("Declared in", displayPath(info.declaredIn, app.cwd)));
    out.push(row("Saved in", `${displayPath(paths.localSettings(app.cwd), app.cwd)} ${theme.muted(localFolderOf(app.cwd) === app.cwd ? "(this folder only)" : "(the project's, for its worktrees too)")}`));
    if (info.masked) out.push(theme.muted("Values that look like secrets are masked."));
    if (info.hidden) out.push(theme.warning("It contains invisible or control characters, shown as ⟨U+…⟩."));
    for (const c of info.cut ?? []) out.push(theme.warning(`Cut to fit: ${c}.`));
    out.push("", theme.muted(approvalMeaning(app.model?.provider, trustedByUser(app.cwd))));
    return out;
}

/** Shown the card, and approved if the user says yes; false if they didn't (or it changed meanwhile). */
export async function approveMcp(app: App, name: string): Promise<boolean> {
    for (;;) {
        if (!(await trustForApproval(app))) return false;
        const info = app.mcp.describe(name);
        if (!info?.fingerprint) return false;
        if (!(await confirm(app, `Allow ${info.label} to run?`, mcpCardLines(app, info)))) return false;
        try {
            const st = await app.mcp.approve(name, info.fingerprint);
            await withProgress(app, [theme.permission(bold(`Connecting ${info.label}…`))], () => app.mcp.start(st));
            return true;
        } catch (e) {
            if (!(e instanceof McpApprovalError)) throw e;
            app.notice(e.message, "warn");
            // Changed while the card was open (or trust was taken back): look again.
            if (e.code !== "changed" && e.code !== "needs_trust") return false;
        }
    }
}

/** What a connected server offers, in a few words. */
export function offered(s: { tools: unknown[]; resources?: unknown[]; templates?: unknown[]; prompts?: unknown[] }): string {
    const n = (k: number, one: string) => `${k} ${one}${k === 1 ? "" : "s"}`;
    const parts = [n(s.tools.length, "tool")];
    const res = (s.resources?.length ?? 0) + (s.templates?.length ?? 0);
    if (res) parts.push(n(res, "resource"));
    if (s.prompts?.length) parts.push(n(s.prompts.length, "prompt"));
    return parts.join(" · ");
}

export async function mcpCommand(app: App, args: string) {
    const [sub, name] = args.split(/\s+/);
    const guarded = async (fn: () => Promise<unknown>) => {
        try {
            await fn();
        } catch (e) {
            if (!(e instanceof McpApprovalError)) throw e;
            app.notice(e.message, "warn");
        }
    };
    if (sub === "reconnect" && name) {
        await guarded(async () => {
            const st = await app.mcp.reconnect(name);
            if (st.status === "needs-approval") app.notice(`${name} needs approval${st.approval?.reason === "changed" ? " again: what it runs changed" : ""}. Run /mcp to review it.`, "warn");
        });
        return;
    }
    // What the GUI (or an edit to .mcp.json) changed since.
    await app.mcp.sync();
    for (;;) {
        const servers = [...app.mcp.servers.values()];
        if (!servers.length) {
            app.print([
                "",
                heading("MCP servers"),
                theme.muted("  None configured. Add one with:"),
                `    ${bold("cavvy mcp add <name> -- <command> [args…]")}        ${theme.muted("(stdio)")}`,
                `    ${bold("cavvy mcp add --transport http <name> <url>")}   ${theme.muted("(HTTP)")}`,
                theme.muted(`  or edit "mcpServers" in ${displayPath(paths.userSettings(), app.cwd)} / a project .mcp.json.`),
            ]);
            return;
        }
        const statusText = (s: (typeof servers)[number]) => {
            switch (s.status) {
                case "connected":
                    return theme.success(`✔ connected · ${offered(s)}${s.era ? ` · ${s.era}` : ""}`);
                case "needs-auth":
                    return theme.warning("needs sign-in");
                case "failed":
                    return theme.error(`✘ failed: ${truncate(visible((s.error ?? "").split("\n")[0]!).text, 60)}`);
                case "needs-approval":
                    return theme.warning(s.approval?.reason === "changed" ? "needs approval again (changed)" : s.approval?.reason === "legacy" ? "needs approval once more" : "needs approval");
                case "connecting":
                case "pending":
                    return theme.muted("connecting…");
                case "disabled":
                    return theme.muted(s.approval?.state === "rejected" ? "rejected" : "disabled");
                default:
                    return theme.muted(s.status);
            }
        };
        const pick = (await app.requests.showDialog(
            new SelectDialog<string>({
                title: "MCP servers",
                items: servers.map((s) => ({ label: bold(visible(s.name).text), value: s.name, description: statusText(s), detail: s.source === "project" ? ".mcp.json" : s.config.plugin ? `plugin ${s.config.plugin.split("@")[0]}` : "settings" })),
                numbers: true,
            }),
        )) as string | undefined;
        if (!pick) return;
        const st = app.mcp.servers.get(pick);
        const info = app.mcp.describe(pick);
        if (!st || !info) continue;
        type A = "approve" | "reject" | "revoke" | "reconnect" | "tools" | "resources" | "prompts" | "error" | "disable" | "enable" | "signin" | "signout";
        const actions: SelectItem<A>[] = [];
        const project = st.source === "project";
        const approval = st.approval?.state;
        const offInFile = st.config.disabled === true;
        if (project && !offInFile && (approval === "needs-approval" || approval === "rejected")) actions.push({ label: approval === "rejected" ? "Enable (review and approve)…" : "Review and approve…", value: "approve", description: "saved to this folder's local settings" });
        if (project && (approval === "needs-approval" || approval === "approved")) actions.push({ label: "Reject", value: "reject", description: "keeps it off until you approve it again" });
        if (st.status === "needs-auth") actions.push({ label: "Sign in…", value: "signin", description: "opens your browser" });
        if (st.status === "connected") {
            actions.push({ label: "Show tools", value: "tools" });
            if (st.resources?.length || st.templates?.length) actions.push({ label: "Show resources", value: "resources", description: "attach one with @" });
            if (st.prompts?.length) actions.push({ label: "Show prompts", value: "prompts", description: "run one as /mcp__…" });
            actions.push({ label: "Reconnect", value: "reconnect" }, { label: "Disable for this session", value: "disable" });
        }
        if (info.transport !== "stdio" && app.mcp.signedIn(st.name)) actions.push({ label: "Sign out", value: "signout", description: "forgets the stored token" });
        if (st.status === "failed") actions.push({ label: "Show error", value: "error" }, { label: "Reconnect", value: "reconnect" });
        // A rejected project server is enabled through the card above, never straight away.
        if (st.status === "disabled" && (!project || mayStart(st))) actions.push({ label: "Enable", value: "enable", description: "for this session" });
        if (project && approval === "approved" && !st.approval?.viaAll) actions.push({ label: "Revoke approval", value: "revoke", description: "stops it; it asks again" });
        const header = project
            ? mcpCardLines(app, info)
            : [theme.muted(info.transport !== "stdio" ? `${info.url ?? ""}${info.transport !== "http" ? ` (${info.transport === "sse" ? "SSE" : "WebSocket"})` : ""}` : [info.command, ...(info.args ?? []).map((a) => `‹${a}›`)].join(" ")), theme.muted(st.config.plugin ? `source: plugin ${st.config.plugin}` : "source: settings")];
        if (st.status === "needs-auth") header.unshift(theme.warning("This server needs you to sign in. Choose Sign in to open the sign-in page in your browser."));
        if (project && offInFile) header.unshift(theme.muted('Turned off in .mcp.json ("disabled": true).'));
        if (approval === "rejected") header.unshift(theme.muted("You rejected this server."));
        const a = (await app.requests.showDialog(new SelectDialog<A>({ title: info.label, header, items: actions, numbers: true }))) as A | undefined;
        if (!a) continue;
        if (a === "approve") {
            await approveMcp(app, st.name);
        } else if (a === "enable") {
            await app.mcp.enable(st.name);
        } else if (a === "reject") {
            await guarded(() => app.mcp.reject(st.name));
        } else if (a === "revoke") {
            await guarded(() => app.mcp.revoke(st.name));
        } else if (a === "reconnect") {
            await guarded(() => withProgress(app, [theme.permission(bold(`Reconnecting ${info.label}…`))], () => app.mcp.reconnect(st.name)));
        } else if (a === "disable") {
            await st.client?.close();
            st.client = undefined;
            st.status = "disabled";
        } else if (a === "signin") {
            const shown = { url: "" };
            const r = await withProgress(
                app,
                [theme.permission(bold(`Signing in to ${info.label}…`)), "", theme.muted("Finish signing in in your browser. If it didn't open, open the link printed above.")],
                (signal) =>
                    app.mcp.signIn(st.name, (url) => {
                        shown.url = url;
                        app.print(["", theme.muted(`  Sign-in link for ${info.label}:`), `  ${url}`]);
                        openInBrowser(url);
                    }, signal),
            ).catch((e: Error) => {
                app.notice(`Sign-in to ${info.label} didn't finish: ${redact(e.message)}`, "error");
                return null;
            });
            if (r === undefined) app.notice(`Sign-in to ${info.label} cancelled.`, "warn");
            else if (r) app.notice(r.status === "connected" ? `Signed in to ${info.label}: connected.` : `Signed in to ${info.label}, but it didn't connect: ${redact((r.error ?? r.status).split("\n")[0]!)}`, r.status === "connected" ? "info" : "warn");
        } else if (a === "signout") {
            await app.mcp.signOut(st.name);
            app.notice(`Signed out of ${info.label}.`);
        } else if (a === "resources") {
            app.print(["", heading(`${info.label} resources`), ...(st.resources ?? []).slice(0, 200).map((r) => `  ${bold(`@${visible(st.name).text}:${visible(maskConfigValues(r.uri, st.config)).text}`)} ${theme.muted(truncate(visible(maskConfigValues(r.title ?? r.description ?? r.name ?? "", st.config).split("\n")[0]!).text, Math.max(10, termCols() - r.uri.length - st.name.length - 10)))}`), ...((st.resources?.length ?? 0) > 200 ? [theme.muted(`  … and ${st.resources!.length - 200} more (type @${visible(st.name).text}: to search them)`)] : []), ...(st.templates ?? []).map((t) => `  ${theme.muted("template")} ${bold(visible(maskConfigValues(t.uriTemplate, st.config)).text)} ${theme.muted(truncate(visible(maskConfigValues(t.description ?? t.name ?? "", st.config).split("\n")[0]!).text, 60))}`)]);
            return;
        } else if (a === "prompts") {
            const cmds = app.mcp.promptCommands().filter((p) => p.server === st.name);
            app.print(["", heading(`${info.label} prompts`), ...cmds.map((p) => `  ${bold(`/${p.command}`)}${p.args ? " " + theme.subtle(p.args) : ""} ${theme.muted(truncate(visible(p.description).text, 70))}`)]);
            return;
        } else if (a === "tools") {
            app.print(["", heading(`${info.label} tools`), ...st.tools.map((t) => `  ${bold(visible(t.name).text)}${t.annotations?.readOnlyHint ? theme.muted(" (read-only)") : ""} ${theme.muted(truncate(visible(maskConfigValues((t.description ?? "").split("\n")[0]!, st.config)).text, termCols() - t.name.length - 20))}`)]);
            return;
        } else if (a === "error") {
            app.print(["", heading(`${info.label} error`), ...(info.error ?? "").split("\n").map((l) => theme.error("  " + l))]);
            return;
        }
    }
}
