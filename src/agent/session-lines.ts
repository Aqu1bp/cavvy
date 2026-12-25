// A session file's lines: what each may hold, and reading one from disk without trusting it.

import { eachLine } from "../util/lines";
import { APP_NAME } from "../config/name";
import { LEGACY } from "../config/legacy";
import { SUGGEST_LIMITS } from "./suggest-limits";
import type { SuggestedBy } from "../server/protocol/suggestions";
import type { BackgroundTaskInfo } from "../backends/live/info";
import type { GoalRecord } from "./goal";
import type { ScheduledJob } from "./schedule";
import type { SuggestionRecord } from "./suggestions";
import type { PlanLink } from "../server/protocol/session";
import type { NoticeData, NoticeAccount, NoticeStopped, NoticeLimit, StoppedTask } from "../server/protocol/timeline";
import { redactedJson, redact } from "../util/redact";
import { type Fields, fits, isObject, whole, type Needed, type Shape } from "../util/shape";
import type { Message, TodoItem, Usage } from "../providers/types";

/**
 * Content as the providers will see it: text and tool results redacted, so a
 * key pasted into a prompt or printed by a tool reaches neither the
 * transcript nor any model. Assistant turns keep their signed or encrypted
 * reasoning byte for byte (replay verifies it); their text, tool inputs and
 * raw wire copies are redacted like everything else.
 */
export function redactMessage(m: Message): Message {
    if (m.role === "assistant") {
        const plain = JSON.stringify(m);
        const red = redactedJson(m);
        return red === plain ? m : (JSON.parse(red) as Message);
    }
    let changed = false;
    const content = m.content.map((p) => {
        if (p.type === "text") {
            const text = redact(p.text);
            if (text === p.text) return p;
            changed = true;
            return { ...p, text };
        }
        if (p.type === "tool_result") {
            const c = redact(p.content);
            if (c === p.content) return p;
            changed = true;
            return { ...p, content: c };
        }
        // Checked (and redacted) when it was attached: a value registered since, while it waited in the queue, too.
        if (p.type === "file") {
            const name = redact(p.name);
            const text = p.kind === "text" ? redact(p.text) : undefined;
            if (name === p.name && (text === undefined || text === (p as { text: string }).text)) return p;
            changed = true;
            return { ...p, name, ...(text !== undefined ? { text } : {}) };
        }
        return p;
    });
    return changed ? { ...m, content } : m;
}

/**
 * How a turn ended when that isn't in the conversation itself (an error, the
 * output limit, max turns): shown when the session is opened again, never
 * sent to a model. `index` is how many messages there were when it happened,
 * so it belongs to the turn of the prompt before it.
 */
export interface TurnNotice extends NoticeData {
    index: number;
    level: "info" | "warn" | "error";
    text: string;
    at: number;
    /** What it's about, one short line each (the background tasks Cavvy stopped): shown folded under the text. */
    details?: string[];
}

export type Line =
    | ({ t: "meta" } & SessionMeta)
    | { t: "msg"; m: Message }
    | { t: "model"; model: string }
    | { t: "account"; provider: string; id: string }
    | { t: "fastMode"; enabled: boolean }
    | { t: "title"; title: string }
    /** kept: the last message before it goes on after the summary, the same message moved (the GUI shows it once, where it went). */
    | { t: "compact"; summary: string; /** Compacted while idle, before the prompt cache expired. */ idle?: true; kept?: true }
    | { t: "rewind"; count: number }
    /** Message `index` taken out (a steer its backend never took): what came after it, its notices and backends' places, move back one. Older versions skip these lines. */
    | { t: "withdraw"; index: number }
    /** unknown: no price was known; at: when spent (ms), absent in older records. */
    | { t: "usage"; usage: Usage; cost: number; model: string; unknown?: true; at?: number }
    | ({ t: "notice" } & TurnNotice)
    /** An agent backend's own session (Claude Code) or thread (Codex); id null forgets it. */
    | { t: "backend"; provider: string; id: string | null; synced?: number; fork?: boolean; canFork?: boolean; folder?: string; history?: string; unsent?: string }
    /**
     * A native thread set aside for its place (ParkedBackend), by its home: id null, none kept there any longer. Older
     * versions skip these lines: they had forgotten the thread (the backend line with id null written with it).
     */
    | { t: "parked"; provider: string; id: string | null; synced?: number; fork?: boolean; canFork?: boolean; folder: string; history?: string; unsent?: string }
    /** A plan the agent presented (ExitPlanMode), kept so it can be saved or taken elsewhere later: Claude Code's never reach the messages. */
    | { t: "plan"; id: string; text: string; at: number }
    /** A plan taken to a new worktree: where it came from, or where it went. Older versions skip these lines. */
    | { t: "planLink"; link: PlanLink }
    /** A task the agent suggested, as it is now (the last line for its id wins). Older versions skip these lines. */
    | { t: "suggestion"; s: SuggestionRecord }
    /** Suggested tasks the user tagged in a message here ("session#id"), which its agent may update the notes of. Older versions skip these lines. */
    | { t: "tagged"; keys: string[] }
    /** This session was brought in from a Claude Code or Codex session (the first messages). */
    | ({ t: "import" } & ImportRecord)
    /** A backend session or thread one of this session's sub-agents (Task, delegate) ran on. */
    | { t: "subagent"; provider: string; id: string }
    /** Its durable schedules as they are now (the last line wins). */
    | { t: "schedules"; jobs: ScheduledJob[] }
    /** The /goal set in this session; null when it ended. Older versions skip these lines. */
    | { t: "goal"; goal: GoalRecord | null }
    /** When it last did work (Session.worked): the sidebar's order. Older versions skip these lines. */
    | { t: "worked"; at: number }
    /** A background task as it is now (the last line for its id wins): started, or ended. Older versions skip these lines. */
    | { t: "bgtask"; task: BackgroundTaskInfo }
    /** A background task's report the agent hasn't been given yet (its id and start), or that it now has. Older versions skip these lines. */
    | { t: "report"; id: string; at: number; text?: string; told?: true }
    /** `model` refused a request for the images of the messages at `indexes` (see refuseImages). Older versions skip these lines. */
    | { t: "imagesRefused"; model: string; indexes: number[] }
    /** The other worktree of its repository the agent works in now (it entered one); null when it's back in the session's folder. Older versions skip these lines. */
    | { t: "workdir"; path: string | null }
    /** A worktree its calls made (worktree-owners.ts): its folder, and when git made it (ms). Older versions skip these lines. */
    | { t: "made"; path: string; at: number }
    | { t: "unmade"; path: string; at: number }
    /** Its calls from before worktrees were recorded as they were made have been matched with them (Runtime.backfillMade). */
    | { t: "madeScanned" };

/**
 * Where an imported session came from. It stays in the file for good, so the
 * same CLI session isn't imported twice, whatever later happens to the
 * backend's id (a failed resume, a compaction).
 */
export interface ImportRecord {
    /** The agent provider it belongs to: "claude-code" or "codex". */
    source: string;
    /** The CLI's own session (thread) id. */
    id: string;
    /** When the CLI session started, if known. */
    startedAt?: number;
    importedAt: number;
    /** Messages imported (the first ones in the file). */
    messages: number;
    /** Earlier messages of the CLI session that weren't. */
    omitted: number;
    /** Provenance copied into a fork, not ownership of the imported CLI session. */
    inherited?: true;
}

/** Plans and links kept in memory; the file keeps them all. */
export const PLANS_KEPT = 20;

/** A plan's text as stored: more than any plan needs. */
export const PLAN_MAX_CHARS = 200_000;

export interface PresentedPlan {
    id: string;
    text: string;
    at: number;
}

export function validGoal(g: unknown): GoalRecord | undefined {
    const x = g as Record<string, unknown> | null;
    if (!x || typeof x.condition !== "string" || !x.condition.trim()) return undefined;
    return { condition: x.condition, setAt: typeof x.setAt === "number" ? x.setAt : 0 };
}

/** What a usage line counts: a figure that isn't one counts nothing. */
export function validUsage(l: Extract<Line, { t: "usage" }>): { model: string; usage: Usage; cost: number } | undefined {
    const u = l.usage as Partial<Record<keyof Usage, unknown>> | null;
    if (typeof l.model !== "string" || !u || typeof u !== "object") return undefined;
    return {
        model: l.model,
        usage: { inputTokens: count(u.inputTokens), outputTokens: count(u.outputTokens), cacheReadTokens: count(u.cacheReadTokens), cacheWriteTokens: count(u.cacheWriteTokens), webSearchRequests: count(u.webSearchRequests) },
        cost: count(l.cost),
    };
}

export function validSuggestedBy(v: unknown): v is SuggestedBy {
    const x = v as Record<string, unknown> | null;
    return Boolean(x) && typeof x === "object" && typeof x!.key === "string" && typeof x!.session === "string" && typeof x!.title === "string";
}

/** A suggestion's latest record, in place (its order stays when it was made); the oldest go past the limit (the file keeps them). */
export function keepSuggestion(map: Map<string, SuggestionRecord>, r: SuggestionRecord) {
    map.set(r.id, r);
    if (map.size > SUGGEST_LIMITS.kept) {
        // Oldest resolved first: a pending one stays where it can.
        const gone = [...map.values()].find((x) => x.state !== "pending" && x.state !== "starting") ?? map.values().next().value!;
        map.delete(gone.id);
    }
}

export function validLink(l: unknown): l is PlanLink {
    const x = l as Record<string, unknown> | null;
    return Boolean(x) && (x!.role === "from" || x!.role === "to") && ["session", "folder", "path", "branch"].every((k) => typeof x![k] === "string") && typeof x!.at === "number" && (x!.plan === undefined || typeof x!.plan === "string");
}

const TASK_KINDS = ["agent", "shell", "monitor", "workflow", "other"];

const TASK_STATUSES = ["running", "done", "failed", "stopped"];

/** A background task as read from disk, or undefined if it isn't one. */
/** A background task's report, by the task's id and start: ids start again with each Agent. */
export function reportKey(t: { id: string; startedAt: number }): string {
    return `${t.id}@${t.startedAt}`;
}

export function validTask(t: unknown): BackgroundTaskInfo | undefined {
    const v = t as Partial<BackgroundTaskInfo> | undefined;
    if (!v || typeof v.id !== "string" || !v.id || typeof v.provider !== "string" || typeof v.label !== "string" || typeof v.startedAt !== "number") return undefined;
    if (!TASK_KINDS.includes(v.kind as string) || !TASK_STATUSES.includes(v.status as string)) return undefined;
    return {
        id: v.id,
        // A shell of Harness's own, saved before the rename (src/config/legacy.ts), is Cavvy's.
        provider: v.provider === LEGACY.name ? APP_NAME : v.provider,
        kind: v.kind!,
        label: v.label,
        ...(typeof v.toolUseId === "string" ? { toolUseId: v.toolUseId } : {}),
        ...(typeof v.turnId === "string" ? { turnId: v.turnId } : {}),
        startedAt: v.startedAt,
        status: v.status!,
        ...(typeof v.endedAt === "number" ? { endedAt: v.endedAt } : {}),
        stoppable: v.stoppable === true,
        ...(v.lost === true ? { lost: true } : {}),
        ...(v.withProcess === true ? { withProcess: true } : {}),
        ...(v.byUser === true ? { byUser: true } : {}),
    };
}

const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const place = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

/** What a message's parts can't be read without, by type (a file's, by its kind too). One not known here (a newer version's) is kept. */
const IMAGE: Shape = { mediaType: "string", data: "string" };
const PARTS: Record<string, Shape> = {
    text: { text: "string" },
    thinking: { text: "string" },
    image: IMAGE,
    "file text": { name: "string", text: "string" },
    "file pdf": { name: "string", data: "string" },
    "file saved": { name: "string", path: "string" },
    tool_call: { id: "string", name: "string", input: "object" },
    tool_result: { toolCallId: "string", content: "string", "images?": [IMAGE] },
};
const SESSION: Shape = { id: "string", title: "string" };
const TODO_STATES: readonly unknown[] = ["pending", "in_progress", "completed"];
const TODO: Record<string, Shape> = { content: "string", status: (v) => TODO_STATES.includes(v) };
/** And its bookkeeping: what isn't whole goes, without the rest of it. */
const META: Record<string, Shape> = {
    kind: "string",
    display: "string",
    imagesRefused: ["string"],
    resends: ["string"],
    peers: [{ from: SESSION, text: "string" }],
    from: SESSION,
    asked: { what: "string", provider: "string", "thread?": "string" },
    compactedState: { todos: [{ ...TODO, "activeForm?": "string" }], "approvedPlan?": "string" },
};

/** The to-dos in a saved list, without what isn't one. */
export function readTodos(list: unknown): TodoItem[] {
    return (Array.isArray(list) ? list : []).filter((t): t is TodoItem => fits(t, TODO)).map(({ content, status, activeForm }) => ({ content, status, ...(typeof activeForm === "string" ? { activeForm } : {}) }));
}

/** What of a compaction's to-do list and plan can be read: they have no other copy, so what's odd in one costs only itself. */
function readState(v: unknown): Fields | undefined {
    if (!isObject(v) || !(Array.isArray(v.todos) || typeof v.approvedPlan === "string")) return undefined;
    return {
        todos: readTodos(v.todos),
        ...(typeof v.approvedPlan === "string" ? { approvedPlan: v.approvedPlan } : {}),
    };
}
const TOKENS = { "cacheReadTokens?": "number", "cacheWriteTokens?": "number", "cacheWrite1hTokens?": "number", "reasoningTokens?": "number", "webSearchRequests?": "number", "cost?": "number", "resolvedModel?": "string", "fastMode?": "boolean", "costEstimated?": "boolean", } satisfies Needed<Usage>;
/** (A reason to stop that isn't known here is a newer version's.) */
const SAID: Shape = { "stopReason~": "string", "usage~": { inputTokens: "number", outputTokens: "number", ...TOKENS, "billing?": (v) => v === "plan" || v === "api" } };
/** What a provider said, sent back to it as it was. */
const RAW: Shape = { "anthropic~": ["object"], "openai~": "object", "responses~": ["object"] };

function wholePart(p: unknown): boolean {
    if (!isObject(p) || typeof p.type !== "string" || (p.type === "file" && typeof p.kind !== "string")) return false;
    return whole(p, p.type === "file" ? `file ${p.kind}` : p.type, PARTS);
}
const wholeMeta = ([k, v]: [string, unknown]) => v === undefined || !Object.hasOwn(META, k) || fits(v, META[k]!);
function readMeta(meta: Fields): Fields {
    const state = readState(meta.compactedState);
    return Object.fromEntries(Object.entries(meta).map((e): [string, unknown] => (e[0] === "compactedState" && state && !wholeMeta(e) ? [e[0], state] : e)).filter(wholeMeta));
}

/** A message as read from disk, without what in it can't be read; undefined if it isn't one. */
export function savedMessage(m: unknown): Message | undefined {
    if (!isObject(m) || (m.role !== "user" && m.role !== "assistant") || !Array.isArray(m.content)) return undefined;
    let out = m;
    const parts = m.content.every(wholePart) ? m.content : m.content.filter(wholePart);
    if (parts !== m.content) out = { ...out, content: parts };
    if (m.meta !== undefined && (!isObject(m.meta) || !Object.entries(m.meta).every(wholeMeta))) out = { ...out, meta: isObject(m.meta) ? readMeta(m.meta) : undefined };
    // Whose it was, what it cost and why it ended: said of it, and looked up by. Without them its words are still there.
    if (m.role === "assistant" && !(typeof m.provider === "string" && typeof m.model === "string" && fits(m, SAID))) {
        const { usage, stopReason, ...rest } = out;
        const said = (v: unknown) => (typeof v === "string" ? v : "");
        out = { ...rest, provider: said(m.provider), model: said(m.model), ...(fits({ stopReason }, SAID) ? { stopReason } : {}), ...(fits({ usage }, SAID) ? { usage } : {}) };
    }
    // Without it the message is sent as its parts say; so it is where they aren't all here, which it would bring back.
    if (m.raw !== undefined && (parts !== m.content || !fits(m.raw, RAW))) out = { ...out, raw: undefined };
    return out as unknown as Message;
}

/**
 * A line as read from disk; undefined for a torn one, and one that doesn't say what its kind must. Everything that reads
 * a session file reads its lines here, so what one of them skips they all do: the list counts the messages the session has.
 */
export function savedLine(raw: string): Line | undefined {
    let l: unknown;
    try {
        l = JSON.parse(raw);
    } catch {
        return undefined;
    }
    if (!isObject(l) || typeof l.t !== "string") return undefined;
    switch (l.t) {
        case "msg": {
            const m = savedMessage(l.m);
            return m && (m === l.m ? l : { ...l, m }) as Line;
        }
        case "meta": return typeof l.id === "string" && typeof l.cwd === "string" ? (l as Line) : undefined;
        case "title": return typeof l.title === "string" ? (l as Line) : undefined;
        case "model": return typeof l.model === "string" ? (l as Line) : undefined;
        case "rewind": return place(l.count) ? (l as Line) : undefined;
        case "withdraw": return place(l.index) ? (l as Line) : undefined;
        case "imagesRefused": return typeof l.model === "string" && Array.isArray(l.indexes) && l.indexes.every(place) ? (l as Line) : undefined;
        case "import": return typeof l.source === "string" && typeof l.id === "string" ? ({ ...l, startedAt: typeof l.startedAt === "number" ? l.startedAt : undefined, importedAt: count(l.importedAt), messages: count(l.messages), omitted: count(l.omitted) } as Line) : undefined;
        // What it clears is gone whatever its summary is.
        case "compact": return (typeof l.summary === "string" ? l : { ...l, summary: "" }) as Line;
        default: return l as Line;
    }
}

/** How a message's line starts (write: redactedJson keeps the key order). */
export const MSG_LINE = '{"t":"msg",';

/** What a compaction empties, or only changes what it empties: lines of these before the last one needn't be read. */
export const CLEARED_BY_COMPACT = new Set<string>(["msg", "rewind", "withdraw", "notice", "imagesRefused"]);

/** A message's line, parsed when its message is first read (undefined: a torn line, or one that isn't a message). */
export function lazyMessage(raw: string): Line {
    let m: Message | undefined;
    let read = false;
    return {
        t: "msg",
        get m() {
            if (!read) {
                read = true;
                const l = savedLine(raw);
                if (l?.t === "msg") m = l.m;
            }
            return m as Message;
        },
    } as Line;
}

export function markRefused(m: Message, model: string) {
    if (m.role !== "user" || m.meta?.imagesRefused?.includes(model)) return;
    m.meta = { ...m.meta, imagesRefused: [...(m.meta?.imagesRefused ?? []), model] };
}

/** A notice line as read from disk, or undefined if it isn't one. */
export function turnNotice(l: Partial<TurnNotice>): TurnNotice | undefined {
    if (typeof l.text !== "string" || typeof l.index !== "number") return undefined;
    const level = l.level === "error" || l.level === "warn" ? l.level : "info";
    const details = Array.isArray(l.details) ? l.details.filter((d): d is string => typeof d === "string") : [];
    return { index: l.index, level, text: l.text, at: typeof l.at === "number" ? l.at : 0, ...(details.length ? { details } : {}), ...noticeData(l) };
}

export const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;

/** A notice's NoticeData as read from disk: what isn't well formed is left out (it's then drawn by its level). */
export function noticeData(l: Partial<NoticeData>): NoticeData {
    const out: NoticeData = {};
    if (str(l.source)) out.source = l.source;
    if (str(l.title)) out.title = l.title;
    if (str(l.link) && /^https?:\/\//.test(l.link)) out.link = l.link;
    const a = l.account as Partial<NoticeAccount> | undefined;
    if (a && str(a.provider) && str(a.cli) && str(a.name) && (a.how === "native" || a.how === "returned" || a.how === "handoff")) {
        const stopped = Array.isArray(a.stopped) ? stoppedTasks(a.stopped) : [];
        out.account = { provider: a.provider, cli: a.cli, name: a.name, how: a.how, ...(a.dropped === true ? { dropped: true as const } : {}), ...(stopped.length ? { stopped } : {}) };
    }
    const s = l.stopped as Partial<NoticeStopped> | undefined;
    const tasks = s && Array.isArray(s.tasks) ? stoppedTasks(s.tasks) : [];
    if (s && str(s.provider) && str(s.cli) && tasks.length) out.stopped = { provider: s.provider, cli: s.cli, tasks };
    const m = l.limit as Partial<NoticeLimit> | undefined;
    if (m && str(m.provider) && str(m.accountId) && str(m.name)) {
        out.limit = { provider: m.provider, accountId: m.accountId, name: m.name, ...(str(m.window) ? { window: m.window } : {}), ...(typeof m.resetsAt === "number" ? { resetsAt: m.resetsAt } : {}), ...(m.credits === true ? { credits: true as const } : {}) };
    }
    if (l.compacted === true) out.compacted = true;
    if (l.wake === true) out.wake = true;
    return out;
}

/** NoticeData redacted as a notice's text is: what a CLI said, and the commands of tasks a switch stopped. */
export function redactedData(d: NoticeData): NoticeData {
    const out: NoticeData = { ...d };
    const tasks = (l: StoppedTask[]) => l.map((t) => ({ label: redact(t.label), ...(t.command ? { command: redact(t.command) } : {}) }));
    if (d.title) out.title = redact(d.title);
    if (d.link) out.link = redact(d.link);
    if (d.account?.stopped) out.account = { ...d.account, stopped: tasks(d.account.stopped) };
    if (d.stopped) out.stopped = { ...d.stopped, tasks: tasks(d.stopped.tasks) };
    return out;
}

export function stoppedTasks(l: unknown[]): StoppedTask[] {
    return l.filter((t): t is StoppedTask => Boolean(t) && str((t as StoppedTask).label)).map((t) => ({ label: t.label, ...(str(t.command) ? { command: t.command } : {}) }));
}

/** The last notice is a switch on `provider` with no message since (at `index`): the next switch there is one with it. */
export function mergesWith(last: TurnNotice, provider: string, index: number): boolean {
    return last.account?.provider === provider && last.index === index;
}

/**
 * Adds a notice as it's kept: a switch on the CLI the last one switched, with no message between them, takes that
 * one's place (Session.recordSwitch wrote it merged). Reading the file back does the same, so a reopened session
 * shows what the live one did.
 */
export function addNotice(notices: TurnNotice[], n: TurnNotice) {
    const last = notices.at(-1);
    if (n.account && last && mergesWith(last, n.account.provider, n.index)) notices[notices.length - 1] = n;
    else notices.push(n);
}

/** The notices of the turns a rewind to `count` messages keeps. */
export function noticesUpTo(notices: TurnNotice[], count: number): TurnNotice[] {
    return notices.filter((n) => n.index <= count);
}

export interface SessionMeta {
    id: string;
    cwd: string;
    createdAt: number;
    version: string;
    /** Frozen system prompt; reused on resume so the prompt prefix stays identical. */
    system?: string;
    /** Made by forking another session (src/agent/fork.ts). */
    forkOf?: ForkOrigin;
    /** Started by another session's agent (src/agent/peers.ts StartSession): its id. Such a session can't start more. */
    startedBy?: string;
    /** The folder it was started from, when Cavvy made it a worktree of its own there: the project it's listed under. */
    from?: string;
    /** The branch the user picked for that worktree to start from. */
    startedOn?: string;
    /** Its folder is on a branch already (a pull request's, a plan's, a suggested task's): its agent isn't told to make one. */
    onBranch?: true;
    /** Started by the user from another session's suggested task (tasks.start). */
    suggestedBy?: SuggestedBy;
    /** Made to sort its project's suggested tasks (suggestions.sort): its agent may update the notes of them all. */
    sorts?: true;
}

export interface ForkOrigin {
    id: string;
    /** The original's title when it was forked. */
    title: string;
    /** Messages copied from it. */
    messages: number;
    /** When it was forked: prompts checkpointed before this are the original's (their file history is there). */
    at: number;
}

/** What reading a file, from a checkpoint's end when it has one, came to. */
interface ReadLines {
    meta?: SessionMeta;
    lines: Line[];
    /** Each message line's length: what a checkpoint would hold of it, about. */
    sizes: WeakMap<Line, number>;
    /** Nothing in the file. */
    empty: boolean;
    /** Characters read, to set against bytes (a line's length is in characters: non-ASCII text is more bytes). */
    chars: number;
    endsWithNewline: boolean;
    end: number;
}

/** A session file's lines from `from`'s offset on. A line at a time (eachLine): a session of any size, never all of it as one string. */
export function readLines(file: string, from: { offset: number; state: { meta: SessionMeta } } | undefined, upTo?: number): ReadLines {
    let meta = from?.state.meta;
    const lines: Line[] = [];
    const sizes = new WeakMap<Line, number>();
    let empty = !from;
    let chars = 0;
    const { endsWithNewline, end } = eachLine(file, (raw) => {
        empty = false;
        chars += raw.length + 1;
        if (!raw.trim()) return;
        // A message: parsed when it's needed (most are before a compaction, and the session needs none of those).
        if (raw.startsWith(MSG_LINE)) {
            lines.push(lazyMessage(raw));
            sizes.set(lines[lines.length - 1]!, raw.length);
            return;
        }
        const l = savedLine(raw);
        if (l?.t === "meta") meta = metaOf(l);
        else if (l) lines.push(l);
    }, undefined, from?.offset ?? 0, upTo);
    return { meta, lines, sizes, empty, chars, endsWithNewline, end };
}

function metaOf(l: Extract<Line, { t: "meta" }>): SessionMeta {
    return { id: l.id, cwd: l.cwd, createdAt: count(l.createdAt), version: typeof l.version === "string" ? l.version : "", system: typeof l.system === "string" ? l.system : undefined, ...(isObject(l.forkOf) && typeof l.forkOf.id === "string" ? { forkOf: l.forkOf } : {}), ...(typeof l.startedBy === "string" ? { startedBy: l.startedBy } : {}), ...(typeof l.from === "string" ? { from: l.from } : {}), ...(typeof l.startedOn === "string" ? { startedOn: l.startedOn } : {}), ...(l.onBranch === true ? { onBranch: true as const } : {}), ...(validSuggestedBy(l.suggestedBy) ? { suggestedBy: l.suggestedBy } : {}), ...(l.sorts === true ? { sorts: true as const } : {}) };
}
