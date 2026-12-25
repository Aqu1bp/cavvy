// What Claude Code asks Cavvy mid-turn, answered the same way for a live session and a process per turn: its hooks,
// and whether a call may run.

import { backendMatcher, claudeCodeHookOutput, type HookEvent } from "../agent/hooks";
import type { HookConfig } from "../config/settings";
import type { PermissionMode } from "../permissions/modes";
import { servedBrowserTool } from "../tools/browser-tools";
import { servedSimulatorTool } from "../tools/simulator-tools";
import { servedComputerTool } from "../tools/computer-tools";
import { servedSessionTool } from "../tools/session-tools";
import { servedSuggestTool } from "../tools/suggest-tools";
import { NOBODY_TO_ASK, titleFor, toCavvy, type PendingTool } from "./claude-items";
import { MODES, usersOwnAsk } from "./claude-policy";
import { claudeQuestions, claudeRecord, claudeText, type ClaudeFields, type ClaudeHook, type ClaudePermission } from "./claude-protocol";
import type { BackendTurn, SessionHost } from "./types";

/** The answer that turns a request down, or undefined where there's no address for one. */
export function refusal(m: ClaudeFields, message: string) {
    if (typeof m.request_id !== "string" || !m.request_id) return undefined;
    const req = claudeRecord(m.request);
    const response = req?.subtype === "can_use_tool"
        ? { subtype: "success", request_id: m.request_id, response: { behavior: "deny", message, interrupt: true, toolUseID: claudeText(req.tool_use_id) } }
        : { subtype: "error", request_id: m.request_id, error: message };
    return { type: "control_response", response };
}

/** Whether Cavvy runs the hooks of this tool of its own itself, as BrowserAct and the rest: the CLI's run would be a second one. */
function hooksRunHere(server: string | undefined, tool: unknown): boolean {
    return Boolean(servedBrowserTool(server, tool) || servedSimulatorTool(server, tool) || servedComputerTool(server, tool) || servedSessionTool(server, tool) || servedSuggestTool(server, tool));
}

/** Cavvy's hooks for the events Claude Code runs itself. */
export class ClaudeHooks {
    private callbacks = new Map<string, { event: HookEvent; hook: HookConfig }>();

    /** One matcher group per handler: Claude Code matches, runs them at once and merges their answers, calling back (hook_callback) for each. */
    registration(session: Pick<SessionHost, "hookHandler">, own: BackendTurn["hooks"]): { hooks?: Record<string, { matcher?: string; hookCallbackIds: string[]; timeout?: number }[]> } {
        if (!own || !session.hookHandler) return {};
        const hooks: Record<string, { matcher?: string; hookCallbackIds: string[]; timeout?: number }[]> = {};
        let n = 0;
        for (const [event, list] of Object.entries(own) as [HookEvent, HookConfig[]][]) {
            // Prompt hooks Claude Code runs itself, with its own model (claudePromptHooks).
            const called = list.filter((hook) => hook.type !== "prompt");
            if (!called.length) continue;
            hooks[event] = called.map((hook) => {
                const id = `cavvy_${n++}`;
                this.callbacks.set(id, { event, hook });
                return { ...(hook.matcher ? { matcher: backendMatcher(event, hook.matcher) } : {}), hookCallbackIds: [id], timeout: hook.timeout ?? 60 };
            });
        }
        return n ? { hooks } : {};
    }

    /** What a hook says, or why it's refused. One that fails says nothing (Cavvy has shown why): Claude Code goes on as if it weren't there. */
    async answer({ callback_id, input }: ClaudeHook, session: Pick<SessionHost, "hookHandler">, server: string | undefined, signal: AbortSignal): Promise<{ output: Record<string, unknown> } | { refused: string }> {
        const cb = this.callbacks.get(callback_id);
        const handler = session.hookHandler;
        if (!cb || !handler) return { refused: "Declined an unknown Claude Code hook." };
        if (input.hook_event_name != null && input.hook_event_name !== cb.event) return { refused: "Declined a mismatched Claude Code hook." };
        if (hooksRunHere(server, input.tool_name)) return { output: {} };
        const r = await handler(cb.event, cb.hook, input, signal).catch(() => undefined);
        return { output: r ? claudeCodeHookOutput(cb.event, r) : {} };
    }
}

export interface PermissionAsk {
    session: Pick<SessionHost, "setMode" | "canAsk" | "askQuestions" | "approvePlan" | "permission">;
    orchestrator: BackendTurn["orchestrator"];
    /** The mode Claude Code is in, and whether it says why it asks (saysWhyItAsks). */
    cliMode: string;
    saysWhy: boolean;
    /** Withdrawn, or its process ended. */
    signal?: AbortSignal;
    /** The call it's about, while it's open. */
    tool(): PendingTool | undefined;
    /** The sub-agent asking, if one is. */
    asker: { agentType?: string; asker?: string; background?: boolean };
    refused(message: string): void;
    /** The user turned down its question or plan: it ends the turn there. */
    turnedDown(): void;
    /** The answer changes its mode. */
    modeChanged(mode: PermissionMode): void;
}

/** Whether a call may run, a question's answers, or what the user says to a plan: as Claude Code takes them. */
export async function answerPermission(req: ClaudePermission, host: PermissionAsk): Promise<Record<string, unknown>> {
    const raw = req.input;
    const turnDown = (message: string) => {
        host.turnedDown();
        return { behavior: "deny", message, interrupt: true };
    };
    const inMode = (mode: PermissionMode) => {
        host.modeChanged(mode);
        return { updatedPermissions: [{ type: "setMode", mode: MODES[mode], destination: "session" }] };
    };
    if (req.tool_name === "AskUserQuestion") {
        const questions = claudeQuestions(raw.questions);
        if (!questions) {
            const message = "Declined an invalid Claude Code question.";
            host.refused(message);
            return { behavior: "deny", message, interrupt: true };
        }
        const answers = await host.session.askQuestions(questions, (answered) => {
            const call = host.tool();
            if (call) call.answered = answered;
        });
        if (!answers && host.session.canAsk?.() === false) return { behavior: "deny", message: NOBODY_TO_ASK };
        if (!answers) return turnDown("The user dismissed the question without answering.");
        return { behavior: "allow", updatedInput: { ...raw, answers: Object.fromEntries(questions.map((q, i) => [q.question, (answers[i] ?? []).join(", ")])) } };
    }
    if (req.tool_name === "ExitPlanMode") {
        const r = await host.session.approvePlan(claudeText(raw.plan) ?? "");
        if (r.approved) {
            const mode = r.mode ?? "default";
            host.session.setMode(mode);
            return { behavior: "allow", updatedInput: raw, ...inMode(mode) };
        }
        const fb = r.feedback?.trim();
        // Taken to another session: this turn stops here, still in plan mode.
        if (r.handoff) return turnDown(`The user is carrying out this plan in another session instead. ${fb ?? ""} Don't continue it here.`);
        return fb ? { behavior: "deny", message: `The user wants changes to the plan:\n${fb}` } : turnDown("The user rejected the plan. Wait for them to say how to proceed.");
    }
    // Cavvy's own tools: what a delegated agent does is checked when it does it, and run_with_secrets checks its command itself.
    const own = host.orchestrator;
    if (own && own.tools.some((t) => !own.cliDecides?.includes(t) && req.tool_name === `mcp__${own.name}__${t}`)) return { behavior: "allow", updatedInput: raw };
    const { name, input } = toCavvy(req.tool_name, raw);
    const reason = typeof req.decision_reason === "string" && req.decision_reason.trim() ? req.decision_reason : undefined;
    const { agentType, asker, background } = host.asker;
    // Asked while it runs in its own bypass mode because the user said to: not Cavvy's to wave through.
    const ownBypassAsk = host.cliMode === "bypassPermissions" && usersOwnAsk(name, req, host.saysWhy);
    // Asked in its own mode, which decided this needs the user (BackendPermission.ownMode).
    const a = await host.session.permission({ ...(host.signal ? { signal: host.signal } : {}), toolName: name, input, title: titleFor(name, input), reason, callId: req.tool_use_id, ownMode: true, ...(agentType ? { agentType } : {}), ...(asker ? { asker } : {}), ...(background ? { background: true } : {}), ...(ownBypassAsk ? { ownBypassAsk } : {}) });
    if (a.allow) return { behavior: "allow", updatedInput: a.updatedInput ?? raw, ...(a.mode ? inMode(a.mode) : {}) };
    return { behavior: "deny", message: a.message, interrupt: a.stop };
}
