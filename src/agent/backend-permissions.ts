// What an agent CLI asks before a call: Cavvy's rules, hooks and reviewer answer, or the user does.
import { mcpServerOf } from "./reach";
import { deniedWithin, workingBashRules } from "../permissions/rules";
import { expandPath } from "../util/files";
import type { Decision } from "../permissions/checker";
import { childMode } from "./subagent-setup";
import { MCP_SERVER_NAME } from "../config/name";
import { coerceInput, validateInput } from "../tools/index";
import type { PermissionMode } from "../permissions/modes";
import type { Tool, ToolState } from "../tools/types";
import { redact } from "../util/redact";
import { readOnlyRefusal, oneLineSummary } from "./turn-notes";
import { isReadOnlyCommand } from "../permissions/read-only";
import { backendTool, declinedCall } from "./backend-events";
import type { Declined } from "./backend-events";
import type { BackendPermission, PermissionAnswer } from "../backends/types";
import type { AgentOptions } from "./agent";
import type { BackendRunner } from "./backend-runner";
import type { ToolCalls } from "./tool-calls";
import type { AgentHooks } from "./agent-hooks";
import type { ServedTools } from "./served-tools";
import type { ServerTool } from "../mcp/server";
import type { AgentDef } from "./agents";

/** What it needs of the agent. */
export interface BackendPermissionsHost {
    readonly backend: Pick<BackendRunner, "runningIn">;
    readonly calls: Pick<ToolCalls, "toolContext">;
    findTool(name: string): Tool<any> | undefined;
    readonly hooks: Pick<AgentHooks, "run">;
    readonly nativeDefs: Map<string, AgentDef>;
    readonly o: Pick<AgentOptions, "checker" | "host" | "memoryDir" | "mode" | "readOnly" | "sessionMode" | "settings">;
    readonly served: Pick<ServedTools, "secretsPermission">;
    readonly serverTools: ServerTool[];
    readonly state: Pick<ToolState, "cwd" | "projectRoot">;
}

export class BackendPermissions {
    constructor(private readonly host: BackendPermissionsHost) {}

    /**
     * A CLI's own ask (BackendPermission.native: Antigravity's): the user answers it, with Allow and Deny, and Cavvy's
     * rules, mode and hooks decide none of it. Only a read-only agent of Cavvy's stays read-only, as it was asked to.
     */
    private async nativePermission(req: BackendPermission, signal: AbortSignal, declined?: Declined): Promise<PermissionAnswer> {
        const tool = this.host.findTool(req.toolName) ?? backendTool(req.toolName, req.title, req.readOnly);
        const input = req.input;
        if (this.host.o.readOnly) {
            const reads = tool.category === "read" || tool.category === "network" || (tool.name === "Bash" && isReadOnlyCommand(String(input.command ?? "")));
            if (!reads) return { allow: false, message: readOnlyRefusal(tool.name, String(input.command ?? "")), stop: false };
        }
        if (!this.host.o.host.askPermission) return { allow: false, message: `Permission to use ${tool.name} was not granted (non-interactive session).`, stop: false };
        let title = req.title ?? tool.name;
        try {
            title = tool.title(input as any) || title;
        } catch {
            // keep the backend's title
        }
        let preview = req.preview;
        if (!preview) {
            try {
                preview = await tool.preview?.(input, this.host.calls.toolContext("", signal));
            } catch {
                // preview is optional
            }
        }
        const answer = await this.host.o.host.askPermission({
            tool,
            input,
            title,
            decision: { behavior: "ask", ...(req.reason ? { reason: req.reason } : {}) },
            preview: oneLineSummary(preview),
            ...(req.agentLabel ? { agentLabel: req.agentLabel } : {}),
            ...(req.callId ? { callId: req.callId } : {}),
            ...(req.background ? { background: true, signal } : req.signal ? { signal } : {}),
        });
        if (signal.aborted) return { allow: false, message: "Interrupted by user", stop: true };
        if (answer.allow) return { allow: true };
        const fb = answer.feedback?.trim();
        if (!answer.unanswered) declined?.(declinedCall(tool.name, title, input), fb, req.reason);
        if (fb) return { allow: false, message: `The user declined this tool call and said:\n${redact(fb)}`, stop: false, fromUser: true };
        return { allow: false, message: "The user declined this tool call. Stop and wait for the user to tell you how to proceed; don't retry it.", stop: true };
    }

    /**
     * A PermissionRequest hook approved other input than the backend asked about: it goes back to the
     * backend to run (Claude Code takes it; Codex refuses it), once it passes what the original had to.
     */
    private rewrittenByHook(tool: Tool<any>, raw: Record<string, unknown>, mode: PermissionMode, cwd: string): PermissionAnswer {
        const own = this.host.findTool(tool.name);
        const input = own ? coerceInput(own, raw) : raw;
        const invalid = own ? validateInput(own, input) : undefined;
        if (invalid) return { allow: false, message: `A PermissionRequest hook changed the input to something invalid: ${invalid}`, stop: false };
        if (this.host.o.readOnly) {
            const reads = tool.category === "read" || tool.category === "network" || (tool.name === "Bash" && isReadOnlyCommand(String(input.command ?? "")));
            if (!reads) return { allow: false, message: readOnlyRefusal(tool.name, String(input.command ?? "")), stop: false };
        }
        const d = this.host.o.checker.check(tool, input, mode, cwd, { cli: true });
        if (d.behavior === "deny") return { allow: false, message: d.reason ?? "Denied by a permission rule.", stop: false };
        return { allow: true, updatedInput: input };
    }

    /**
     * A permission prompt from the backend. Its own permission system decided
     * to ask; Cavvy's rules then apply: deny rules (and Cavvy's
     * protected files) refuse it, an explicit allow rule approves it, and
     * anything else goes to the user. Cavvy's mode defaults never
     * approve on the user's behalf what the backend wanted confirmed, except
     * where the ask says nothing of its own: Codex asking about every command,
     * or a read-only agent asking because of Cavvy's own rule. There a
     * read-only command Cavvy would run for its own models runs. A CLI's own
     * ask (native) goes to the user as it is (nativePermission).
     */
    async backendPermission(req: BackendPermission, signal: AbortSignal, declined?: Declined): Promise<PermissionAnswer> {
        if (req.native) return this.nativePermission(req, signal, declined);
        // Cavvy's, not a server of the user's by that name (a sub-agent gets none of Cavvy's).
        if (req.toolName === `mcp__${MCP_SERVER_NAME}__run_with_secrets` && this.host.serverTools.some((t) => t.name === "run_with_secrets")) return this.host.served.secretsPermission(req, signal, declined);
        const tool = this.host.findTool(req.toolName) ?? backendTool(req.toolName, req.title, req.readOnly);
        // One of Cavvy's agents Claude Code runs: its own permissionMode, as when Cavvy runs it.
        const own = req.agentType ? this.host.nativeDefs.get(req.agentType) : undefined;
        // A read-only agent in a session in Bypass: the user isn't asked there, so what it reads is checked as the session's own
        // calls are, in another folder or over the network too (the session itself runs anything there unasked).
        const bypass = Boolean(this.host.o.readOnly) && this.host.o.sessionMode?.() === "bypassPermissions";
        const input = req.input;
        const mode = bypass ? "bypassPermissions" : childMode(req.asMode ?? this.host.o.mode.get(), own?.permissionMode);
        // In Bypass, where a command the backend runs in another folder isn't asked about, it's checked as run from that folder.
        const cwd = mode === "bypassPermissions" && req.elsewhere ? req.elsewhere : (this.host.backend.runningIn ?? this.host.state.cwd);
        // One the mode doesn't decide: deny rules and Cavvy's protections only, as bypass checks them.
        if (req.exempt) {
            const d = this.host.o.checker.check(tool, input, "bypassPermissions", cwd, { memoryDir: this.host.o.memoryDir });
            if (d.behavior === "deny") return { allow: false, message: d.reason ?? "Denied by a permission rule.", stop: false };
            // Its own plan file is under its home, which configures it, but is no configuration itself.
            const plan = req.planFile !== undefined && req.planFile === input.file_path;
            const config = tool.category === "edit" && !plan && this.host.o.checker.check(tool, input, "default", cwd, { memoryDir: this.host.o.memoryDir }).config;
            if (d.behavior === "allow" && !config) return { allow: true };
        }
        // A read-only agent (explore) on a backend: reads, searches and read-only commands only.
        if (this.host.o.readOnly) {
            const reads = !req.widens && (tool.category === "read" || tool.category === "network" || (tool.name === "Bash" && isReadOnlyCommand(String(input.command ?? ""))));
            if (!reads) return { allow: false, message: readOnlyRefusal(tool.name, String(input.command ?? ""), req.widens ? "it asks for more access than the sandbox gives" : undefined), stop: false };
        }
        // The CLI's own mode decided this needs the user. Not for a read-only agent: Cavvy has it ask (its own rule).
        const ownMode = req.ownMode === true && !this.host.o.readOnly;
        // Approved without asking: by an allow rule, an action the user allowed for the session, or an edit Cavvy's mode
        // approves (accept edits: inside the workspace), unless the CLI's own mode decided it needs the user.
        const approves = (d: Decision) => d.behavior === "allow" && (Boolean(d.rule) || d.remembered === true || (tool.category === "edit" && !ownMode));
        const asCli = { memoryDir: this.host.o.memoryDir, cli: true };
        let decision = this.host.o.checker.check(tool, input, mode, cwd, asCli);
        let ruled = approves(decision);
        for (const p of req.otherPaths ?? []) {
            if (decision.behavior === "deny") break;
            const d = this.host.o.checker.check(tool, { ...input, file_path: p }, mode, cwd, asCli);
            if (d.behavior === "deny") decision = d;
            else if (!approves(d)) ruled = false;
        }
        // In Bypass nothing is asked about, whatever the backend wanted confirmed: past the deny rules (and, for a read-only
        // agent, the read-only check above), it runs.
        // Not what Claude Code asks about there because a hook or a rule of the user's says to.
        if (mode === "bypassPermissions" && decision.behavior === "allow" && !req.ownBypassAsk) ruled = true;
        const command = tool.name === "Bash" ? String(input.command ?? "") : "";
        // Allowed as read-only by the checker: no ask rule, nothing with credentials, not left to a sandbox.
        const saysNothing = (req.asksAlways ?? this.host.o.readOnly) && !ownMode;
        if (command && saysNothing && decision.behavior === "allow" && !decision.sandbox && isReadOnlyCommand(command)) ruled = true;
        // Likewise a read, search or listing (or a to-do list) Cavvy would let its own models do without asking.
        if (req.asksAlways && !ownMode && decision.behavior === "allow" && (tool.category === "read" || tool.category === "meta" || tool.name === "WebSearch")) ruled = true;
        if (req.widens) {
            // More access for the backend's sandbox: never in plan mode, never past a deny rule or into Cavvy's credential
            // store, and asked about in every mode but bypass (which gives the CLI everything anyway).
            if (mode === "plan") return { allow: false, message: "Plan mode is active: no extra permissions until the user approves a plan.", stop: false };
            const deny = this.host.o.settings().permissions?.deny ?? [];
            const access: ["read" | "write", string[]][] = [
                ["read", req.widens.read],
                ["write", req.widens.write],
            ];
            for (const [kind, list] of access) {
                for (const p of list) {
                    const abs = expandPath(p, cwd);
                    const rule = deniedWithin(deny, abs, this.host.state.projectRoot, kind);
                    if (rule) return { allow: false, message: `Denied: the permission rule ${rule} covers ${abs}.`, stop: false };
                    if (this.host.o.checker.isProtectedArea(abs)) return { allow: false, message: `Denied: ${abs} holds Cavvy's credential store.`, stop: false };
                }
            }
            // Asked about, but in Bypass (Codex can keep an earlier mode's policy until its turn ends).
            ruled = mode === "bypassPermissions" && decision.behavior === "allow";
        }
        if (decision.behavior === "deny") return { allow: false, message: decision.reason ?? "Denied by a permission rule.", stop: false };
        let title = req.title ?? tool.name;
        try {
            title = tool.title(input as any) || title;
        } catch {
            // keep the backend's title
        }
        // Bypass: whatever an agent CLI (or its sub-agent) still asks about runs (above), as in the CLI's own bypass mode,
        // where it asks about nothing. Deny rules and Cavvy's credential store refused it above (extra sandbox access too).
        // Codex and Grok told to ask only so PreToolUse hooks see the call (hooksOnly): the mode decides, as it would have.
        if (req.hooksOnly && decision.behavior === "allow") ruled = true;
        // But what an agent CLI asks about in Bypass that is catastrophic (rm -rf ~, mkfs; on a server, a push to the
        // default branch) reaches the user, whatever else allowed it.
        const guarded = mode === "bypassPermissions" && decision.behavior === "allow" ? this.host.o.checker.bypassGuard(tool, input, cwd) : undefined;
        if (guarded) {
            decision = guarded;
            ruled = false;
        }
        // A PreToolUse hook that asks wants the user, whatever the rules say. So does a command in another folder
        // (Grok), but for a read-only agent in a session in Bypass.
        if (req.hookDecision === "ask" || (req.elsewhere && mode !== "bypassPermissions")) ruled = false;
        if (ruled) return { allow: true };
        // A PreToolUse hook approved it: as for Cavvy's own tools, past everything but deny rules and dangerous commands.
        if (req.hookDecision === "allow" && !decision.dangerous) return { allow: true };
        if (this.host.o.settings().hooks?.PermissionRequest?.length) {
            const h = await this.host.hooks.run("PermissionRequest", { tool_name: tool.name, tool_input: input, ...(tool.category === "mcp" ? { mcp_server: mcpServerOf(tool.name) } : {}) }, signal);
            // continue: false ends the turn whatever the hook decided, as on every event.
            if (h?.stop) return { allow: false, message: `Stopped by PermissionRequest hook: ${h.stop}`, stop: true };
            if (h?.permission?.behavior === "allow") return h.updatedInput ? this.rewrittenByHook(tool, h.updatedInput, mode, cwd) : { allow: true };
            if (h?.permission?.behavior === "deny") return { allow: false, message: h.permission.message || "Denied by a PermissionRequest hook.", stop: Boolean(h.permission.interrupt) };
        }
        if (!this.host.o.host.askPermission) {
            return { allow: false, message: `Permission to use ${tool.name} was not granted (non-interactive session). ${req.reason ?? ""} Allow it with --allowedTools, a permission rule, or --permission-mode.`.replace(/\s+/g, " ").trim(), stop: false };
        }
        let preview = req.preview;
        if (!preview) {
            try {
                preview = await tool.preview?.(input, this.host.calls.toolContext("", signal));
            } catch {
                // preview is optional
            }
        }
        preview = oneLineSummary(preview);
        const ask = {
            // A call the backend gave only part of: nothing to allow for the session, or always.
            ...(req.incomplete ? { ...decision, grant: undefined } : this.host.o.checker.withGrant(tool, input, decision, cwd)),
            behavior: "ask" as const,
            reason: decision.behavior === "ask" ? (decision.reason ?? req.reason) : req.reason,
            suggestions: req.incomplete ? [] : (decision.suggestions ?? (command ? workingBashRules(command) : tool.category === "mcp" ? [tool.name] : undefined)),
            sandbox: undefined,
            needsClassifier: undefined,
        };
        const answer = await this.host.o.host.askPermission({ tool, input, title, decision: ask, preview, ...(req.agentLabel || req.asker ? { agentLabel: req.agentLabel ?? req.asker } : {}), ...(req.callId ? { callId: req.callId } : {}), ...(req.background ? { background: true, signal } : req.signal ? { signal } : {}) });
        if (signal.aborted) return { allow: false, message: "Interrupted by user", stop: true };
        if (answer.setMode) this.host.o.mode.set(answer.setMode);
        if (answer.rules?.length) {
            this.host.o.checker.allowForSession(answer.rules);
            if (answer.scope && answer.scope !== "session") this.host.o.host.saveRules?.(answer.rules, answer.scope);
        }
        if (answer.allow) {
            const grant = answer.grant ? ask.grant : undefined;
            // "Allow once" covers this call; with a grant, so does the rest of the session. A yes to part of a call
            // isn't one to the next call that looks the same, even for the session.
            if (!req.incomplete) this.host.o.checker.approve(tool, input, cwd, { sandbox: decision.sandbox, grant });
            if (grant) this.host.o.checker.applyGrant(grant);
            return { allow: true, mode: answer.setMode };
        }
        const fb = answer.feedback?.trim();
        // With what it said it's for: the access Codex asks for is named there alone.
        if (!answer.unanswered) declined?.(declinedCall(tool.name, title, input), fb, req.reason);
        if (fb) return { allow: false, message: `The user declined this tool call and said:\n${redact(fb)}`, stop: false, fromUser: true };
        return { allow: false, message: "The user declined this tool call. Stop and wait for the user to tell you how to proceed; don't retry it.", stop: true };
    }
}
