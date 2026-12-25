// What an agent CLI's turn shows and costs: its events as Cavvy's, its tools by Cavvy's names, its usage.
import { costOf } from "../providers/pricing";
import { signInToolTitle } from "../tools/sign-in-tools";
import { secretToolTitle } from "./secret-tools";
import { DELEGATE_TOOL, orchestratorTitle } from "./delegation";
import { nativeGithubCall } from "../tools/github-tools";
import { nativeServerCall } from "../tools/server-tools";
import { nativeNoteCall } from "../tools/suggestion-note-tools";
import { nativeSessionCall } from "../tools/session-tools";
import { nativeWorktreeCall } from "../tools/worktree-tools";
import { nativeComputerCall } from "../tools/computer-tools";
import { nativeSimulatorCall } from "../tools/simulator-tools";
import { nativeBrowserCall } from "../tools/browser-tools";
import { nativeMonitorCall } from "../tools/monitor";
import { SERVED_SUGGEST_NAME, SuggestTaskTool, nativeSuggestCall } from "../tools/suggest-tools";
import { MCP_SERVER_NAME } from "../config/name";
import { modelRef, type Usage, type ModelInfo } from "../providers/types";
import { redactBackendEvent, todoItems } from "./backend-events";
import type { AgentEvent } from "./agent";
import type { ContextUse } from "./context-use";
import type { Tool, ToolState } from "../tools/types";
import type { ServedTools } from "./served-tools";
import type { Session } from "./session";
import type { SignInWatch } from "./sign-in-watch";

/** What it needs of the agent. */
export interface BackendStreamHost {
    readonly context: Pick<ContextUse, "contextTokens" | "reported" | "turnUsed">;
    emit(e: AgentEvent): void;
    findTool(name: string): Tool<any> | undefined;
    readonly model: ModelInfo;
    readonly served: Pick<ServedTools, "noteServedCall" | "servedMain">;
    readonly session: Pick<Session, "recordUsage">;
    readonly signIns: Pick<SignInWatch, "askedToSignIn" | "pointToSignIn" | "sawSignedOut">;
    todosAre(todos: ToolState["todos"]): void;
    windowReported(window: number): void;
}

export class BackendStream {
    constructor(private readonly host: BackendStreamHost) {}

    /**
     * A model turn took this round's prompt: the backend reported a model's usage (input read) or its output (text,
     * thinking, a tool call). Not a command the CLI answers itself (Codex's /goal status: no model turn, "done"), nor
     * a start that failed: those weren't delivered, and what was waiting (BackendSession.unsent) stays.
     */
    tookPrompt = false;

    /**
     * Backend tool calls use Cavvy's tool (when there is one) for titles
     * and rendering. Their output is redacted here, as Cavvy's own tools
     * redact theirs (keys in a file the backend read, say).
     */
    emit(e: AgentEvent) {
        if (e.type === "text" || e.type === "thinking" || e.type === "tool_call_start" || e.type === "tool_start") this.tookPrompt = true;
        // Tools' results go back to the model in its next request: the cache is read from about now.
        if (e.type === "tool_end") this.requestAt = Date.now();
        e = redactBackendEvent(e);
        this.host.served.noteServedCall(e, this.host.served.servedMain);
        // The CLI's own to-do list (Claude Code's TodoWrite, Antigravity's steps): the session's steps, as Cavvy's own TodoWrite's are.
        if (e.type === "tool_end" && e.call.name === "TodoWrite" && !e.result.isError) {
            const todos = todoItems((e.call.input as { todos?: unknown } | undefined)?.todos);
            if (todos) this.host.todosAre(todos);
        }
        // A command of the CLI's own whose output says something isn't signed in: Cavvy can't add to what its model read, so the pointer follows as news.
        if (e.type === "tool_end" && e.call.name === `mcp__${MCP_SERVER_NAME}__request_sign_in`) this.host.signIns.askedToSignIn((e.call.input as { target?: unknown } | undefined)?.target);
        if (e.type === "tool_end" && e.call.name === "Bash") {
            const recipe = this.host.signIns.sawSignedOut((e.call.input as { command?: unknown } | undefined)?.command, e.result.content, Boolean(e.result.isError));
            if (recipe) this.host.signIns.pointToSignIn(recipe);
        }
        // A suggestion's row is SuggestTask from its first event: its card takes the row's place.
        if (e.type === "tool_call_start" && e.name === SERVED_SUGGEST_NAME && this.host.findTool(SuggestTaskTool.name)) e = { ...e, name: SuggestTaskTool.name };
        // Cavvy's own tools it served (Monitor for Codex) show as those tools.
        if ((e.type === "tool_start" || e.type === "tool_end") && e.call.name.startsWith(`mcp__${MCP_SERVER_NAME}__`)) {
            const served = e.call.name.slice(`mcp__${MCP_SERVER_NAME}__`.length);
            const input = (e.call.input ?? {}) as Record<string, unknown>;
            const native = nativeMonitorCall(served, input) ?? nativeBrowserCall(served, input) ?? nativeSimulatorCall(served, input) ?? nativeComputerCall(served, input) ?? nativeWorktreeCall(served, input) ?? nativeSessionCall(served, input) ?? nativeSuggestCall(served, input) ?? nativeNoteCall(served, input) ?? nativeServerCall(served, input) ?? nativeGithubCall(served, input);
            const tool = native && this.host.findTool(native.name);
            if (native && tool) {
                const call = { ...e.call, ...native };
                let title = native.name;
                try {
                    title = tool.title(native.input as any);
                } catch {
                    // keep the name
                }
                e = e.type === "tool_start" ? { ...e, call, title, tool } : { ...e, call, title };
            }
        }
        if (e.type === "tool_start" || e.type === "tool_end") {
            const call = e.call;
            if (call.name === DELEGATE_TOOL && e.type === "tool_start") this.delegateCalls.push({ id: call.id, input: (call.input ?? {}) as Record<string, unknown>, claimed: false });
            else if (call.name === DELEGATE_TOOL) this.delegateCalls = this.delegateCalls.filter((c) => c.id !== call.id);
        }
        const own = e.type === "tool_start" ? (orchestratorTitle(e.call.name, (e.call.input ?? {}) as Record<string, unknown>) ?? secretToolTitle(e.call.name, (e.call.input ?? {}) as Record<string, unknown>) ?? signInToolTitle(e.call.name, (e.call.input ?? {}) as Record<string, unknown>)) : undefined;
        if (own && e.type === "tool_start") e = { ...e, title: own };
        else if (e.type === "tool_end" && e.title) {
            // Retitled at its end (its input only known then): titled as at its start.
            const tool = this.host.findTool(e.call.name);
            try {
                if (tool) e = { ...e, title: tool.title(e.call.input as any) || e.title };
            } catch {
                // keep the backend's title
            }
        } else if (e.type === "tool_start" && !e.tool) {
            const tool = this.host.findTool(e.call.name);
            if (tool) {
                let title = e.title;
                try {
                    title = tool.title(e.call.input as any) || title;
                } catch {
                    // keep the backend's title
                }
                e = { ...e, tool, title };
            }
        }
        this.host.emit(e);
    }

    /**
     * When the backend's latest request went, or a little before: its cache
     * lasts from then (its usage comes at the end of the turn). The CLI reports
     * a request only once it has answered, so what's known is when the turn
     * started, or when tool results last went back: never a reply's end, which
     * for a long reply would be minutes after the cache was read.
     */
    requestAt?: number;

    /** The backend's context while it works: shown now, with nothing counted (its usage comes at the end of the turn). */
    context(tokens: number, window?: number) {
        if (window && !this.host.model.contextWindow) this.host.windowReported(window);
        if (!this.host.context.reported(tokens)) return;
        this.host.emit({ type: "usage", usage: { inputTokens: 0, outputTokens: 0 }, cost: { usd: 0, estimated: false, unknown: false }, contextTokens: tokens });
    }

    usage(usage: Usage, o: { contextTokens?: number; contextWindow?: number }) {
        if (usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) > 0) this.tookPrompt = true;
        const cost = costOf(usage, this.host.model);
        this.host.session.recordUsage(modelRef(this.host.model), usage, cost.usd, cost.unknown);
        // The backend's own figure, over one Cavvy had from the model's name.
        if (o.contextWindow) this.host.windowReported(o.contextWindow);
        this.host.context.turnUsed(usage, this.requestAt ?? Date.now(), o.contextTokens);
        this.host.emit({ type: "usage", usage, cost, contextTokens: this.host.context.contextTokens });
    }

    /** The backend's open delegate calls: a delegated agent's work shows under the call that started it. */
    private delegateCalls: { id: string; input: Record<string, unknown>; claimed: boolean }[] = [];

    runEnded() {
        this.delegateCalls = [];
    }

    /**
     * Which open delegate call of the backend's a request came from: Codex
     * sends the call's id in _meta; otherwise the arguments tell. The call
     * may not have been seen yet, so this waits a moment for it.
     */
    async claimDelegateCall(args: Record<string, unknown>, meta: Record<string, unknown>): Promise<string | undefined> {
        const id = typeof meta.callId === "string" ? meta.callId : undefined;
        const same = (a: Record<string, unknown>) => ["task", "description", "model", "agent"].every((k) => a[k] === args[k]);
        for (let i = 0; i < 40; i++) {
            // By id when there is one; by the arguments otherwise (or if no call has that id after a moment).
            const open = this.delegateCalls.filter((x) => !x.claimed);
            const c = open.find((x) => id !== undefined && x.id === id) ?? (id === undefined || i >= 10 ? open.find((x) => same(x.input)) : undefined);
            if (c) {
                c.claimed = true;
                return c.id;
            }
            await Bun.sleep(50);
        }
        return undefined;
    }
}
