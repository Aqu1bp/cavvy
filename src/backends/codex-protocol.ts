// What we use of the app-server's messages. Check the whole request before a rule or hook can allow it.

import { TOKEN_FIELDS, tokens, type Tokens } from "./codex-items";

type Fields = Record<string, unknown>;

export function object(x: unknown): x is Fields {
    return x !== null && typeof x === "object" && !Array.isArray(x);
}

function nonempty(x: unknown): x is string {
    return typeof x === "string" && Boolean(x.trim()) && !x.includes("\0");
}

function optionalText(x: unknown) {
    return x == null || typeof x === "string";
}

export function decodeThread(x: unknown) {
    if (!object(x) || !object(x.thread) || !nonempty(x.thread.id)) return;
    return { id: x.thread.id, model: typeof x.thread.model === "string" ? x.thread.model : undefined };
}

const TURN_STATUSES = ["inProgress", "completed", "failed", "interrupted"] as const;

export function decodeTurn(x: unknown) {
    if (!object(x) || !object(x.turn)) return;
    const { id, rootTurnId, error } = x.turn;
    if (!nonempty(id)) return;
    // Only the id is needed to follow a turn: what else can't be read is left out, so its end is never missed.
    const status = TURN_STATUSES.find((s) => s === (x.turn as Fields).status);
    return { id, status, rootTurnId: nonempty(rootTurnId) ? rootTurnId : undefined, error: object(error) && optionalText(error.message) ? error : undefined };
}

export function decodeGoal(x: unknown) {
    if (x == null) return null;
    // Only the objective makes it a goal: a status new to us counts as paused (codexGoal).
    if (!object(x) || !nonempty(x.objective)) return;
    return { objective: x.objective, status: x.status, createdAt: Number.isFinite(x.createdAt) ? x.createdAt : undefined, tokensUsed: count(x.tokensUsed) ? x.tokensUsed : undefined };
}

function count(x: unknown): x is number {
    return typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
}

function breakdown(x: unknown): Tokens | undefined {
    if (!object(x) || !count(x.inputTokens) || TOKEN_FIELDS.some((k) => x[k] != null && !count(x[k]))) return;
    return tokens(x);
}

export function decodeUsage(x: unknown) {
    if (!object(x) || !object(x.tokenUsage)) return;
    const u = x.tokenUsage;
    const total = breakdown(u.total);
    const last = breakdown(u.last);
    if ((!total && !last) || (u.total != null && !total) || (u.last != null && !last)) return;
    if (u.modelContextWindow != null && !count(u.modelContextWindow)) return;
    return { total, last, modelContextWindow: u.modelContextWindow ?? undefined };
}

interface Change {
    kind: { type: "add" | "update" | "delete"; move_path?: string | null };
    path: string;
    diff: string;
}

function changes(x: unknown): x is Change[] {
    return Array.isArray(x) && x.every((c: unknown) => {
        if (!object(c) || !nonempty(c.path) || typeof c.diff !== "string" || !object(c.kind)) return false;
        const { type, move_path } = c.kind;
        return (type === "add" || type === "delete" || type === "update") && (move_path == null || nonempty(move_path));
    });
}

export interface CodexItem extends Fields {
    id: string;
    type: string;
    text?: string | null;
    error?: { message?: string | null } | null;
    /** Any JSON, not always an object. */
    arguments?: unknown;
    changes?: Change[];
    agentsStates?: Record<string, { status?: string; message?: string | null }> | null;
}

/** `done`: it has ended. What its start said needn't be there again. */
export function decodeItem(x: unknown, done = false): CodexItem | undefined {
    if (!object(x) || !nonempty(x.type)) return;
    // The receipt for what we sent: whose it is counts, however much of its content can be read.
    if (x.type === "userMessage") {
        const content = Array.isArray(x.content) ? x.content.filter((c: unknown) => object(c) && nonempty(c.type) && (c.type !== "text" || typeof c.text === "string")) : undefined;
        return { ...x, id: typeof x.id === "string" ? x.id : "", type: x.type, content };
    }
    if (!nonempty(x.id) || !optionalText(x.status)) return;
    if (!optionalText(x.text) || !optionalText(x.tool)) return;
    if (x.error != null && (!object(x.error) || !optionalText(x.error.message))) return;
    if (x.changes !== undefined && !changes(x.changes)) return;
    if (x.agentsStates != null && (!object(x.agentsStates) || !Object.values(x.agentsStates).every((s) => object(s) && (s.status === undefined || typeof s.status === "string") && optionalText(s.message)))) return;
    switch (x.type) {
        case "commandExecution":
            if (!done && !nonempty(x.command)) return;
            break;
        case "fileChange":
            if (!done && !x.changes) return;
            break;
        case "mcpToolCall":
            if (!done && (!nonempty(x.tool) || !nonempty(x.server))) return;
            break;
        case "collabAgentToolCall":
            if ((!done && !nonempty(x.tool)) || (x.receiverThreadIds != null && (!Array.isArray(x.receiverThreadIds) || !x.receiverThreadIds.every(nonempty)))) return;
            break;
        case "subAgentActivity":
            if (!nonempty(x.agentThreadId)) return;
            break;
    }
    return x as CodexItem;
}

/** Invalid async questions fall back to the text of the message. */
export function asyncQuestions(x: unknown) {
    if (!Array.isArray(x) || !x.length) return;
    const questions = [];
    for (const q of x as unknown[]) {
        if (!object(q) || !nonempty(q.title)) return;
        if (q.options != null && (!Array.isArray(q.options) || !q.options.every(nonempty))) return;
        questions.push({ question: q.title, options: (q.options ?? []).map((label: string) => ({ label })) });
    }
    return questions;
}

export function decodeNotification(method: string, x: unknown) {
    if (!object(x)) return;
    const { itemId } = x;
    // Beside a turn's own start and end it only says again which: those are read without it.
    const turnId = (method === "turn/started" || method === "turn/completed") && !nonempty(x.turnId) ? undefined : (x.turnId ?? undefined);
    // The main thread's, where it isn't said (null for a warning about no thread in particular).
    const threadId = x.threadId ?? undefined;
    if (threadId !== undefined && !nonempty(threadId)) return;
    if (turnId !== undefined && !nonempty(turnId)) return;
    const thread = { threadId, turnId };
    switch (method) {
        case "thread/started": {
            const started = decodeThread(x);
            if (started) return { method, params: { ...thread, thread: started } } as const;
            return;
        }
        case "turn/started":
        case "turn/completed": {
            const turn = decodeTurn(x);
            if (!turn) return;
            if (method === "turn/started") return { method, params: { threadId, turnId, turn } } as const;
            // Codex says it's over, whatever it calls how: "unknown" ends the turn, and is no success for a sub-agent.
            return { method, params: { threadId, turnId, turn: { ...turn, status: turn.status && turn.status !== "inProgress" ? turn.status : ("unknown" as const) } } } as const;
        }
        case "item/started":
        case "item/completed": {
            const item = decodeItem(x.item, method === "item/completed");
            if (!item) return;
            return { method, params: { threadId, turnId, item } } as const;
        }
        case "item/fileChange/patchUpdated":
            if (nonempty(itemId) && changes(x.changes)) return { method, params: { threadId, turnId, itemId, changes: x.changes } } as const;
            return;
        case "item/agentMessage/delta":
        case "item/commandExecution/outputDelta":
        case "item/reasoning/textDelta":
        case "item/reasoning/summaryTextDelta":
            if (nonempty(itemId) && typeof x.delta === "string") return { method, params: { threadId, turnId, itemId, delta: x.delta } } as const;
            return;
        case "thread/tokenUsage/updated": {
            const tokenUsage = decodeUsage(x);
            if (tokenUsage) return { method, params: { threadId, turnId, tokenUsage } } as const;
            return;
        }
        case "thread/goal/updated": {
            const goal = decodeGoal(x.goal);
            if (goal !== undefined) return { method, params: { ...thread, goal } } as const;
            return;
        }
        case "thread/goal/cleared":
        case "thread/compacted":
        case "item/reasoning/summaryPartAdded":
            return { method, params: thread } as const;
        case "model/rerouted":
            if (!nonempty(x.toModel) || !optionalText(x.reason)) return;
            return { method, params: { ...thread, toModel: x.toModel, reason: x.reason } } as const;
        case "error":
            if (!object(x.error) || !optionalText(x.error.message) || (x.willRetry != null && typeof x.willRetry !== "boolean")) return;
            return { method, params: { ...thread, error: x.error, willRetry: x.willRetry } } as const;
        case "item/autoApprovalReview/completed":
            if (!object(x.review) || !optionalText(x.review.rationale) || !optionalText(x.review.riskLevel)) return;
            return { method, params: { ...thread, review: x.review, targetItemId: x.targetItemId, action: x.action } } as const;
        case "guardianWarning":
            if (typeof x.message === "string") return { method, params: { ...thread, message: x.message } } as const;
            return;
        case "warning":
        case "configWarning":
        case "deprecationNotice":
            if (!optionalText(x.message) || !optionalText(x.summary)) return;
            break;
        case "account/rateLimits/updated":
        case "hook/completed":
            break;
        default:
            return;
    }
    return { method, params: x } as const;
}

function requestIds(x: unknown) {
    if (!object(x) || !nonempty(x.threadId) || !nonempty(x.turnId) || !nonempty(x.itemId) || !optionalText(x.reason)) return;
    return { threadId: x.threadId, turnId: x.turnId, itemId: x.itemId, reason: typeof x.reason === "string" ? x.reason : undefined };
}

export function commandApproval(x: unknown) {
    const ids = requestIds(x);
    if (!ids || !object(x)) return;
    if (x.commandActions != null && (!Array.isArray(x.commandActions) || !x.commandActions.every((a: unknown) => object(a) && nonempty(a.type)))) return;
    const net = x.networkApprovalContext;
    if (net != null && (!object(net) || !nonempty(net.host))) return;
    // Codex leaves the command out where it only asks for a host.
    if (x.command == null && net) {
        if (x.cwd != null && !nonempty(x.cwd)) return;
        return { ...ids, command: undefined, cwd: x.cwd ?? undefined, networkApprovalContext: net };
    }
    if (!nonempty(x.command) || !nonempty(x.cwd)) return;
    return { ...ids, command: x.command, cwd: x.cwd, networkApprovalContext: net };
}

export function fileApproval(x: unknown) {
    const ids = requestIds(x);
    if (!ids || !object(x) || (x.grantRoot != null && !nonempty(x.grantRoot))) return;
    // The preview comes from the item or patch update. A second list on the approval could disagree.
    if (x.changes !== undefined) return;
    return { ...ids, grantRoot: x.grantRoot };
}

function entry(x: unknown) {
    if (!object(x) || !object(x.path) || !["read", "write", "deny"].some((a) => x.access === a)) return false;
    const path = x.path;
    if (path.type === "path") return nonempty(path.path);
    if (path.type === "glob_pattern") return nonempty(path.pattern);
    return path.type === "special" && object(path.value) && nonempty(path.value.kind) && (path.value.subpath == null || nonempty(path.value.subpath));
}

export function permissionApproval(x: unknown) {
    const ids = requestIds(x);
    if (!ids || !object(x) || !object(x.permissions)) return;
    const asked = x.permissions;
    const { fileSystem: fs, network } = asked;
    // We grant the original object, so a bad entry alongside a valid one must refuse the whole request.
    if (Object.keys(asked).some((k) => k !== "network" && k !== "fileSystem" && asked[k] != null)) return;
    if (network != null && (!object(network) || (network.enabled != null && typeof network.enabled !== "boolean") || Object.keys(network).some((k) => k !== "enabled"))) return;
    if (fs != null) {
        if (!object(fs) || Object.keys(fs).some((k) => !["entries", "read", "write", "globScanMaxDepth"].includes(k))) return;
        if (fs.globScanMaxDepth != null && !Number.isSafeInteger(fs.globScanMaxDepth)) return;
        for (const paths of [fs.read, fs.write]) if (paths != null && (!Array.isArray(paths) || !paths.every(nonempty))) return;
        if (fs.entries != null && (!Array.isArray(fs.entries) || !fs.entries.every(entry))) return;
    }
    if (!fs && !network) return;
    return { ...ids, permissions: x.permissions };
}

export function userInput(x: unknown) {
    const ids = requestIds(x);
    if (!ids || !object(x) || !Array.isArray(x.questions) || !x.questions.length) return;
    const questions = [];
    const seen = new Set<string>();
    for (const [i, q] of (x.questions as unknown[]).entries()) {
        if (!object(q)) return;
        const id = q.id ?? String(i);
        if (!nonempty(id) || seen.has(id) || !nonempty(q.question) || !optionalText(q.header)) return;
        seen.add(id);
        if (q.options != null && !Array.isArray(q.options)) return;
        const options = [];
        for (const o of (q.options ?? []) as unknown[]) {
            if (!object(o) || !nonempty(o.label) || !optionalText(o.description)) return;
            options.push({ label: o.label, description: typeof o.description === "string" ? o.description : undefined });
        }
        questions.push({ id, question: q.question, header: typeof q.header === "string" ? q.header : undefined, options });
    }
    return { ...ids, questions };
}

export function elicitationRequest(x: unknown) {
    if (!object(x) || !nonempty(x.threadId) || !nonempty(x.serverName) || typeof x.message !== "string") return;
    if (x.turnId != null && !nonempty(x.turnId)) return;
    if (x.itemId != null && !nonempty(x.itemId)) return;
    const meta = x._meta ?? {};
    if (!object(meta)) return;
    if (meta.codex_approval_kind != null) {
        // Answered yes or no: what form comes with it isn't read.
        if ((x.mode != null && x.mode !== "form") || !nonempty(meta.codex_approval_kind) || !nonempty(x.message)) return;
        if (meta.codex_approval_kind === "mcp_tool_call" && ((meta.tool_params != null && !object(meta.tool_params)) || (meta.tool_name != null && !nonempty(meta.tool_name)))) return;
    } else if (x.mode === "url") {
        if (!nonempty(x.url)) return;
    } else if (!object(x.requestedSchema)) return; // What of it can be shown, askForm says.
    return { serverName: x.serverName, message: x.message, mode: x.mode, url: x.url, requestedSchema: x.requestedSchema, _meta: meta };
}

export type CodexNotification = NonNullable<ReturnType<typeof decodeNotification>>;
export type TurnCompleted = Extract<CodexNotification, { method: "turn/completed" }>["params"];
export type UsageReport = Extract<CodexNotification, { method: "thread/tokenUsage/updated" }>["params"];

/** A bad patch must invalidate the previous preview, even if the approval asks for a whole folder. */
export function badPatch(method: string, x: unknown) {
    if (!object(x)) return;
    if (method === "item/fileChange/patchUpdated" && nonempty(x.itemId)) return x.itemId;
    if ((method === "item/started" || method === "item/completed") && object(x.item) && x.item.type === "fileChange" && nonempty(x.item.id)) return x.item.id;
}
