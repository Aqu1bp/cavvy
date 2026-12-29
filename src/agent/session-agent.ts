// Interactive sessions replace the agent when the selected model changes.
// The tools, permission mode, settings and MCP requests stay with the session.
import type { BackendWake } from "../backends/types";
import { addPermissionRules } from "../config/settings";
import type { McpAsker } from "../mcp/elicitation";
import { canEnterMode, type PermissionMode } from "../permissions/modes";
import { resolveTarget } from "../providers/model-choice";
import { modelRef, type ModelInfo } from "../providers/types";
import type { Tool } from "../tools/types";
import { runWebSearch } from "../tools/web-tools";
import { redact } from "../util/redact";
import { Agent, type AgentOptions, type Helpers } from "./agent";
import { sessionSampler, type CompletionOptions } from "./helper-requests";

type SessionFields = Pick<AgentOptions, "session" | "checker" | "classifier" | "toolState">;

interface Conversation extends SessionFields {
    model?: ModelInfo;
    mode: PermissionMode;
    tools(): Tool<any>[];
    setMode(mode: PermissionMode, opts: { fromAgent: true }): void;
    complete(system: string, prompt: string, signal?: AbortSignal, opts?: CompletionOptions): Promise<string>;
    adoptWake(wake: BackendWake): void;
    notice(message: string, level: "warn"): void;
}

/** A tool that changes mode already tells the agent in its own response. */
export function setSessionMode(host: { mode: PermissionMode; agent?: Agent; bypassAllowed(): boolean }, mode: PermissionMode, fromAgent = false): boolean {
    const from = host.mode;
    if (!canEnterMode(from, mode, () => host.bypassAllowed())) return false;
    host.mode = mode;
    if (!fromAgent) host.agent?.modeChosen(from, mode);
    return true;
}

/** The noninteractive CLI and SDK supply a completion but no MCP sampler. */
export function agentHelpers(settings: AgentOptions["settings"], complete: NonNullable<Helpers["complete"]>, sample?: Helpers["sample"]): Helpers {
    return {
        complete,
        ...(sample ? { sample } : {}),
        webSearch: (query, signal) => runWebSearch(settings(), query, signal),
        resolveModel: resolveTarget,
    };
}

/** Forms and sampling outside a tool call, including mentions and slash commands. */
export function sessionAsker(c: Conversation, askQuestion: NonNullable<McpAsker["askQuestion"]>): McpAsker {
    return { askQuestion, sample: sessionSampler(c), warn: (m) => c.notice(m, "warn") };
}

interface Setup extends Omit<AgentOptions, keyof SessionFields | "helpers" | "tools" | "mode"> {
    folder: string;
    settingsChanged(): void;
}

export function sessionAgent(c: Conversation, { folder, settingsChanged, ...options }: Setup): Agent {
    const agent = new Agent({
        ...options,
        session: c.session,
        checker: c.checker,
        classifier: c.classifier,
        toolState: c.toolState,
        tools: () => c.tools(),
        mode: { get: () => c.mode, set: (m) => c.setMode(m, { fromAgent: true }) },
        host: {
            ...options.host,
            wake: (w) => c.adoptWake(w),
            saveRules: (rules, scope) => {
                // Agent applies the session grant first. A failed save leaves that grant in place.
                try {
                    addPermissionRules(scope, folder, "allow", rules);
                } catch (e) {
                    const message = e instanceof Error ? e.message : String(e);
                    c.notice(`Allowed for this session only. The rule wasn't saved. ${redact(message)}`, "warn");
                    // Reading a broken file back as empty would drop earlier rules.
                    return;
                }
                settingsChanged();
            },
        },
        helpers: agentHelpers(options.settings, (s, p, sig) => c.complete(s, p, sig), sessionSampler(c)),
    });
    if (c.session.model === undefined) c.session.setModel(modelRef(options.model));
    return agent;
}
