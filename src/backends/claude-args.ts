// Settings and arguments for starting Claude Code, shared with the live path.

import type { HookConfig } from "../config/settings";
import { backendMatcher } from "../agent/hooks";
import { accountEnv } from "../providers/accounts";
import { extraArgs } from "./cli";
import { claudeMcpPolicy } from "./claude-mcp-policy";
import type { BackendTurn, OrchestratorServer } from "./types";
import { STREAM_ARGS } from "./claude-protocol";
import { MODES, cavvyConfigAsks, claudePermissions } from "./claude-policy";

/** Claude Code's tools that change files, off for a read-only sub-agent. */
const READ_ONLY_DENY = ["Write", "Edit", "MultiEdit", "NotebookEdit"];

/** Claude Code's own scheduling, which needs its process to stay up between turns. */
export const CLAUDE_SCHEDULE_TOOLS = ["CronCreate", "CronDelete", "CronList", "ScheduleWakeup"];

/**
 * Cavvy's server as Claude Code is given it: its address says which tools it has. Claude Code reads a server's tools
 * again only when its address changes, not when `tools` does (2.1.354): one offered in the middle of a session never
 * reached the model.
 */
export function servedUrl(o: OrchestratorServer): string {
    return `${o.url}${o.url.includes("?") ? "&" : "?"}tools=${Bun.hash(o.tools.join()).toString(36)}`;
}

/**
 * Cavvy's prompt hooks for the events Claude Code runs, in Claude Code's
 * own settings format: it asks its own small model, as it would for one of
 * its own prompt hooks. A model named as a Cavvy model (provider:model) is
 * left to Claude Code's default.
 */
export function claudePromptHooks(hooks: BackendTurn["hooks"]): { hooks?: Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]> } {
    const out: Record<string, { matcher?: string; hooks: Record<string, unknown>[] }[]> = {};
    for (const [event, list] of Object.entries(hooks ?? {}) as [string, HookConfig[]][]) {
        const groups = list
            .filter((h) => h.type === "prompt" && h.prompt)
            .map((h) => ({
                ...(h.matcher ? { matcher: backendMatcher(event, h.matcher) } : {}),
                hooks: [{ type: "prompt", prompt: h.prompt, timeout: h.timeout ?? 30, ...(h.model && !h.model.includes(":") ? { model: h.model } : {}), ...(h.if ? { if: h.if } : {}), ...(h.statusMessage ? { statusMessage: h.statusMessage } : {}) }],
            }));
        if (groups.length) out[event] = groups;
    }

    return Object.keys(out).length ? { hooks: out } : {};
}

/** What claudeArgs reads of a turn: its spawn settings. */
export type ClaudeSpawnSettings = Pick<BackendTurn, "mode" | "model" | "effort" | "resumeId" | "forkSession" | "maxTurns" | "additionalDirectories" | "pluginDirs" | "readOnly" | "trusted" | "agents" | "rules" | "orchestrator" | "fastMode" | "cwd" | "approvedMcpServers" | "hooks">;

/**
 * `claude -p`'s arguments for a turn's settings: the stream-json protocol, the mode, model and effort, the
 * session to resume, and what keeps it within Cavvy's rules (--settings: permissions, the sandbox,
 * MCP policy, prompt hooks). `append`: the parts of --append-system-prompt (empty ones left out).
 * `mcpWarning`: what the MCP policy says the user should know. `accountDenies: false` leaves out the deny
 * rules for CLI account folders (a live process's fingerprint: accounts added or removed restart nothing).
 */
export function claudeArgs(defId: string, t: ClaudeSpawnSettings, o: { pluginDir?: string; agentsPath?: string; append: (string | undefined)[]; accountDenies?: boolean; memoryDir?: string }): { args: string[]; mcpWarning?: string } {
    const a = [...extraArgs(defId), ...STREAM_ARGS, "--include-partial-messages", "--permission-prompt-tool=stdio", "--permission-mode", MODES[t.mode]];
    if (t.model.id !== "default") a.push("--model", t.model.id);
    if (t.effort && (!t.model.effortLevels || t.model.effortLevels.includes(t.effort))) a.push("--effort", t.effort);
    // A summary of its thinking: in -p, Claude Code asks for none (thinking blocks come empty) and ignores showThinkingSummaries.
    if (t.model.summarizesThinking) a.push("--thinking-display", "summarized");
    if (t.resumeId) a.push("--resume", t.resumeId, ...(t.forkSession ? ["--fork-session"] : []));
    if (t.maxTurns && Number.isFinite(t.maxTurns)) a.push("--max-turns", String(t.maxTurns));
    // Cavvy's tools' instructions too, where none is cut (its MCP server sends Claude Code none: Agent.orchestrator).
    const append = [...o.append, t.readOnly ? undefined : t.orchestrator?.instructions].filter(Boolean).join("\n\n");
    if (append) a.push("--append-system-prompt", append);
    for (const d of t.additionalDirectories) a.push("--add-dir", d);
    if (o.pluginDir) a.push("--plugin-dir", o.pluginDir);
    // Cavvy's plugins, in Claude Code's own format: it runs their commands, agents, skills, hooks and servers.
    if (!t.readOnly) for (const d of t.pluginDirs ?? []) a.push("--plugin-dir", d);
    // An untrusted folder's Claude Code settings (hooks, permission rules), skills, agents and .mcp.json stay off.
    if (!t.trusted) a.push("--setting-sources", "user");
    // Cavvy's agents, for its own Agent tool.
    if (o.agentsPath && t.agents && Object.keys(t.agents).length && !t.readOnly) a.push("--agents", o.agentsPath);
    // Cavvy's deny and ask rules also cover what Claude Code would do without asking.
    // Named accounts add only deny rules for their folders (#375): nothing that changes how Claude Code asks or sandboxes.
    const permissions = claudePermissions(t.rules, o.accountDenies !== false);
    // Edits to Cavvy's own configuration ask in every mode but bypass, as for Cavvy's own tools: Claude Code's own
    // modes (accept edits, auto) would otherwise make them without asking.
    permissions.ask.push(...cavvyConfigAsks([t.rules.root, ...t.additionalDirectories]));
    // Its own schedules would fire only while its process runs (it's stopped at a turn's end, or when idle): Cavvy's schedule tools keep them instead.
    if (t.orchestrator?.tools.includes("schedule_create")) permissions.deny.push(...CLAUDE_SCHEDULE_TOOLS);
    // Always override external preferences: an unsupported model must not silently switch to Opus.
    const fastMode = Boolean(t.fastMode && t.model.supportsFastMode);
    // A named account's memory by its real path: the one Claude Code would use is in a denied account folder (claude-memory.ts).
    const memory = o.memoryDir ? { autoMemoryDirectory: o.memoryDir } : {};
    const mcp = t.trusted && !t.readOnly ? claudeMcpPolicy(t.cwd, t.approvedMcpServers) : { strict: true };
    if (mcp.strict) a.push("--strict-mcp-config");
    if (!t.readOnly) {
        a.push("--settings", JSON.stringify({ permissions, fastMode, ...memory, ...mcp.settings, ...claudePromptHooks(t.hooks) }));
        return { args: a, mcpWarning: mcp.warning };
    }

    // A read-only sub-agent: no edit tools, no MCP servers of its own, and every command asks (Cavvy lets read-only ones run).
    a.push("--disallowedTools", READ_ONLY_DENY.join(","));
    const settings = { fastMode, ...memory, permissions: { deny: [...permissions.deny, ...READ_ONLY_DENY], ask: [...permissions.ask, "Bash"] }, sandbox: { autoAllowBashIfSandboxed: false }, ...claudePromptHooks(t.hooks) };
    a.push("--settings", JSON.stringify(settings));
    return { args: a, mcpWarning: mcp.warning };
}

/** The config folder this turn's Claude Code reads (its skills are under it). */
export function claudeConfigDir(provider: string, t: BackendTurn): string | undefined {
    try {
        return accountEnv(provider, t.accountId, t.cwd).CLAUDE_CONFIG_DIR;
    } catch {
        return process.env.CLAUDE_CONFIG_DIR;
    }
}
