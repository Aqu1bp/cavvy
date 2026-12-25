// What Claude Code may do, what it must ask about and whose decision it is.

import { basename, join } from "path";
import { accountProtectionFolders } from "./account-permissions";
import type { PermissionMode } from "../permissions/modes";
import { isShellTool } from "../tools/types";
import { parseRule, pathPattern } from "../permissions/rules";
import { APP_NAME, cavvyHome, paths } from "../config/paths";
import { currentMcpName, homeAliases } from "../config/legacy";
import type { OrchestratorServer } from "./types";
import { claudeVersionAtLeast, type ClaudeFields } from "./claude-protocol";

/**
 * Claude Code's modes for Cavvy's: each its own counterpart, which decides
 * what it asks the user about (its acceptEdits also runs file commands such
 * as rm, mv and sed without asking).
 */
export const MODES: Record<PermissionMode, string> = {
    default: "default",
    acceptEdits: "acceptEdits",
    plan: "plan",
    auto: "auto",
    bypassPermissions: "bypassPermissions",
};

/** Whether this Claude Code says what kind of reason it asks for (decision_reason_type): seen on 2.1.311, 2.1.332, 2.1.354 and 2.1.358, for a hook's, a rule's and a blocked outside read's. */
export function saysWhyItAsks(version: unknown): boolean {
    return claudeVersionAtLeast(version, 311);
}

/**
 * Whether what Claude Code asks about from its own bypass mode is something the user told it to ask about: a hook or
 * a rule that says ask, or commands kept from reading outside the working folders. Anything else it asks about a
 * command there is its own caution (an `rm` whose target is a variable), which Bypass answers as it does any CLI's
 * ask: it runs, unless it's catastrophic (Agent.backendPermission). `saysWhy`: saysWhyItAsks; an older one's asks
 * can't be told apart, and stay the user's.
 */
export function usersOwnAsk(name: string, req: ClaudeFields, saysWhy: boolean): boolean {
    if (!saysWhy || !isShellTool(name)) return true;
    return req.decision_reason_type === "hook" || req.decision_reason_type === "rule" || req.decision_reason_code === "outside_reads_blocked";
}

/** Claude Code's policy for Cavvy's tools: approved ahead, but for those its own mode decides on. Left out, they're asked about, reviewed or run as the mode says (seen on 2.1.311 to 2.1.358). */
export function servedToolPolicies(o: OrchestratorServer): { name: string; permission_policy: "always_allow" }[] {
    return o.tools.filter((name) => !o.cliDecides?.includes(name)).map((name) => ({ name, permission_policy: "always_allow" }));
}

const PATH_RULE: Record<string, "Read" | "Edit"> = { Read: "Read", Glob: "Read", Grep: "Read", LS: "Read", Edit: "Edit", Write: "Edit", MultiEdit: "Edit", NotebookEdit: "Edit" };

/**
 * One Cavvy rule as Claude Code permission rules, or none when Claude Code
 * has no equivalent (those still apply to whatever it asks about). Paths are
 * resolved the way Cavvy resolves them and passed as absolute (//…)
 * patterns, plus everything under them for a plain path, as Cavvy
 * matches; edit and read rules widen to all of Claude Code's edit or read
 * tools, which only makes a deny or ask rule stricter.
 */
export function claudeRule(raw: string, root: string): string[] {
    const { tool, spec } = parseRule(raw);
    const kind = PATH_RULE[tool];
    if (kind) {
        if (!spec) return [kind];
        const abs = pathPattern(spec, root);
        const rules = [`${kind}(/${abs})`];
        if (!/[*?]/.test(spec)) rules.push(`${kind}(/${abs.replace(/\/+$/, "")}/**)`);
        return rules;
    }

    if (tool === "Bash" || tool === "WebSearch") return [spec ? `${tool}(${spec})` : tool];
    if (tool === "WebFetch") {
        if (!spec) return ["WebFetch"];
        const domain = spec.match(/^domain:(.+)$/)?.[1];
        if (!domain) return [];
        // Cavvy's domain:example.com covers its subdomains; Claude Code's needs *.example.com for those.
        return domain.startsWith("*.") ? [`WebFetch(${spec})`] : [`WebFetch(${spec})`, `WebFetch(domain:*.${domain})`];
    }

    // Every tool: Claude Code takes a bare *; with a path (or a domain), every tool that reads or edits it.
    if (tool === "*") {
        if (!spec) return ["*"];
        if (/^domain:/.test(spec)) return claudeRule(`WebFetch(${spec})`, root);
        return [...claudeRule(`Read(${spec})`, root), ...claudeRule(`Edit(${spec})`, root)];
    }

    if (tool === "Task") return [spec ? `Agent(${spec})` : "Agent"];
    // A rule for Harness's server (mcp__harness__…) is Cavvy's too (legacy.ts); as written, it may be a server of the user's own.
    if (tool.startsWith("mcp__")) return [...new Set([tool, currentMcpName(tool, APP_NAME)])];
    return [];
}

/**
 * Cavvy's deny and ask rules for Claude Code, with its credential store denied outright, and with
 * `accounts`, CLI account folders and sign-in files too.
 */
export function claudePermissions(r: { deny: string[]; ask: string[]; root: string }, accounts = true): { deny: string[]; ask: string[] } {
    // In ~/.harness too, where it's another name for the home or Harness's own beside it (legacy.ts).
    const aliases = homeAliases(cavvyHome());
    const store = [paths.credentialsFile(), paths.mcpOAuth(), paths.providers()].flatMap((f) => [f, ...aliases.map((h) => join(h, basename(f)))]).flatMap((f) => [`Read(/${f})`, `Edit(/${f})`]);
    const folders = (accounts ? [...accountProtectionFolders(), ...aliases.map((h) => join(h, "accounts"))] : []).flatMap((folder) => [`Read(/${folder})`, `Read(/${folder}/**)`, `Edit(/${folder})`, `Edit(/${folder}/**)`]);
    const map = (rules: string[]) => [...new Set(rules.flatMap((x) => claudeRule(x, r.root)))];
    return { deny: [...map(r.deny), ...store, ...folders], ask: map(r.ask) };
}

/**
 * Ask rules for edits to Cavvy's own configuration (a project's .cavvy/ and .mcp.json, at any depth, and the settings
 * files in Cavvy's home): the model mustn't widen its own permissions unseen. Claude Code's edit tools only: in accept edits, its
 * file commands (sed, mv) aren't covered.
 */
export function cavvyConfigAsks(roots: string[]): string[] {
    const abs = (p: string) => `Edit(/${p})`;
    const projects = [...new Set(roots)].flatMap((r) => [join(r, ".cavvy/**"), join(r, "**/.cavvy/**"), join(r, ".mcp.json"), join(r, "**/.mcp.json")]);
    return [...projects, join(cavvyHome(), "*.json")].map(abs);
}
