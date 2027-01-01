// Sessions are append-only JSONL files under ~/.cavvy/projects/<slug>/.
// Each line is one record; a "compact" record starts a fresh history and a
// "rewind" record cuts it back (/rewind).
// Everything is passed through the redactor before it touches disk.

import { appendFileSync, existsSync, openSync, readSync, closeSync, fstatSync, readdirSync, readFileSync, renameSync, statSync, chmodSync, linkSync, unlinkSync, writeFileSync, writeSync } from "fs";
import { basename, dirname, join, resolve } from "path";
import { randomBytes } from "crypto";
import { ensureDir, paths, projectStateDir, APP_NAME, APP_TITLE, APP_VERSION } from "../config/paths";
import { LEGACY } from "../config/legacy";
import type { Message, Usage } from "../providers/types";
import { accountNoticeText, stoppedText, type NoticeAccount, type NoticeData, type NoticeLimit, type NoticeStopped, type PlanLink, type StoppedTask, type SuggestedBy } from "../server/protocol";
import { rewoundAway, SUGGEST_LIMITS, validRecord, type SuggestionRecord } from "./suggestions";
import type { GoalRecord } from "./goal";
import { noteSessionWrite, sessionWriteCount, writtenAfter } from "./session-writes";
import type { BackgroundTaskInfo } from "../backends/live/info";
import { textOf } from "../providers/types";
import { redact, redactedJson } from "../util/redact";
import { eachLine, linesFromEnd } from "../util/lines";
import { digestOf, digestWith, isPromptMessage, type MessagesDigest } from "./history-digest";
import { accountPlace, defaultAccount, historyFolder, validAccountId, type AccountPlace } from "../providers/accounts";
import { validJob, type ScheduledJob } from "./schedule";
import { ownCopy } from "../util/strings";
import { agentCli, baseCli } from "../backends/defs";

export { redactedJson };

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
    /** Part of orchestrated work (src/agent/orchestrate.ts): the lead's session id, and what this one is in it. */
    work?: { id: string; role: "lead" | "worker" | "checker" };
    /** Made to sort its project's suggested tasks (suggestions.sort): its agent may update the notes of them all. */
    sorts?: true;
}

const validWork = (v: unknown): v is NonNullable<SessionMeta["work"]> => {
    const w = v as SessionMeta["work"];
    return Boolean(w) && typeof w!.id === "string" && ["lead", "worker", "checker"].includes(w!.role);
};

export interface ForkOrigin {
    id: string;
    /** The original's title when it was forked. */
    title: string;
    /** Messages copied from it. */
    messages: number;
    /** When it was forked: prompts checkpointed before this are the original's (their file history is there). */
    at: number;
}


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
const PLANS_KEPT = 20;
/** A plan's text as stored: more than any plan needs. */
export const PLAN_MAX_CHARS = 200_000;

export interface PresentedPlan {
    id: string;
    text: string;
    at: number;
}

function validGoal(g: unknown): GoalRecord | undefined {
    const x = g as Record<string, unknown> | null;
    if (!x || typeof x.condition !== "string" || !x.condition.trim()) return undefined;
    return { condition: x.condition, setAt: typeof x.setAt === "number" ? x.setAt : 0 };
}

/** A backend line's record of where its native thread lives (AccountPlace). */
export function placeFields(place: AccountPlace | undefined): { folder?: string; history?: string } {
    return place ? { folder: place.folder, ...(place.history ? { history: place.history } : {}) } : {};
}
function samePlace(a: AccountPlace | undefined, b: AccountPlace | undefined): boolean {
    return a?.folder === b?.folder && a?.history === b?.history;
}
/**
 * Whether a CLI in `place` finds a native thread that lives in `bound`: the same home, or another whose history is
 * the same folder. A place saved before histories were recorded has only its home: that home's history now stands for it.
 */
function findsIn(provider: string, bound: AccountPlace, place: AccountPlace | undefined): boolean {
    if (!place) return false;
    if (bound.folder === place.folder) return true;
    const history = bound.history ?? historyFolder(provider, bound.folder);
    return Boolean(history && place.history && history === place.history);
}

function validSuggestedBy(v: unknown): v is SuggestedBy {
    const x = v as Record<string, unknown> | null;
    return Boolean(x) && typeof x === "object" && typeof x!.key === "string" && typeof x!.session === "string" && typeof x!.title === "string";
}

/** A suggestion's latest record, in place (its order stays when it was made); the oldest go past the limit (the file keeps them). */
function keepSuggestion(map: Map<string, SuggestionRecord>, r: SuggestionRecord) {
    map.set(r.id, r);
    if (map.size > SUGGEST_LIMITS.kept) {
        // Oldest resolved first: a pending one stays where it can.
        const gone = [...map.values()].find((x) => x.state !== "pending" && x.state !== "starting") ?? map.values().next().value!;
        map.delete(gone.id);
    }
}

function validLink(l: unknown): l is PlanLink {
    const x = l as Record<string, unknown> | null;
    return Boolean(x) && (x!.role === "from" || x!.role === "to") && ["session", "folder", "path", "branch"].every((k) => typeof x![k] === "string") && typeof x!.at === "number" && (x!.plan === undefined || typeof x!.plan === "string");
}

/**
 * An agent backend's session behind this one, and how much of this session's
 * history it has seen: `synced` messages. Turns other models answered after
 * that are passed to the backend as context on its next turn.
 */
export interface BackendSession {
    id: string;
    synced: number;
    /** Shared with a fork: never continued in place, only forked (the next turn gets a new id). */
    fork?: boolean;
    /** The CLI advertised native forks at startup. Otherwise the provider's static capability applies. */
    canFork?: boolean;
    /**
     * What it wasn't sent of the conversation before its place: a turn its CLI started by itself (adopted, a wake)
     * moved its place past messages it never saw. Goes with its next prompt; never part of the history other models see.
     */
    unsent?: string;
}

/** Without a native copy the original keeps its session and the fork gets the conversation alone. */
function canShare(provider: string, session: BackendSession): boolean {
    return session.canFork ?? agentCli(provider)?.caps.fork ?? true;
}

/**
 * A native thread the session isn't on now (#413): it switched to an account whose CLI can't find it. Kept for its
 * place, with its own cursor, so a switch back to an account whose CLI finds it again goes on with it, sent only what
 * it missed. One per place: of two that one CLI would find, only the later is kept.
 */
export interface ParkedBackend {
    provider: string;
    place: AccountPlace;
    session: BackendSession;
}

export interface SessionSummary {
    id: string;
    file: string;
    cwd: string;
    createdAt: number;
    updatedAt: number;
    title: string;
    messages: number;
    model?: string;
    /** Its last turn didn't finish: stopped, or cut off (Cavvy quit or stopped while it worked). */
    stopped?: true;
    /** SessionMeta.from. */
    from?: string;
}

/** A new session's id: when it was made, and a random suffix. */
export function newSessionId(): string {
    return `${new Date().toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "-")}-${randomBytes(3).toString("hex")}`;
}

export class Session {
    readonly meta: SessionMeta;
    private loadedMessages: Message[] = [];
    /**
     * What's needed of its messages without them, in their place until something asks for them (readMessages): read from
     * a checkpoint of a session whose messages are most of it (a Claude Code session's, never compacted here).
     */
    private digest?: MessagesDigest;
    get messages(): Message[] {
        if (this.digest) this.readMessages();
        return this.loadedMessages;
    }
    set messages(v: Message[]) {
        this.digest = undefined;
        this.loadedMessages = v;
    }
    /** How many messages it has, not reading them. */
    get messageCount(): number {
        return this.digest ? this.digest.count : this.loadedMessages.length;
    }
    /** Its last message, not reading them all. */
    get lastMessage(): Message | undefined {
        return this.digest ? this.digest.tail.at(-1) : this.loadedMessages.at(-1);
    }
    /** Its last prompt and where it is, not reading them all. */
    get lastPrompt(): { index: number; message: Message } | undefined {
        const d = this.digest;
        const index = d ? d.from : this.loadedMessages.findLastIndex(isPromptMessage);
        const message = d ? d.tail[0] : this.loadedMessages[index];
        return message && isPromptMessage(message) ? { index, message } : undefined;
    }
    /** Its messages from `index` on at least, and where they start (`at`): only its last turn's, where that's all it has read. */
    messagesFrom(index: number): { at: number; messages: readonly Message[] } {
        const d = this.digest;
        if (d && index >= d.from) return { at: d.from, messages: d.tail };
        return { at: 0, messages: this.messages };
    }
    /** Its message at `index`, not reading them all where it's of its last turn. */
    messageAt(index: number): Message | undefined {
        const d = this.digest;
        if (d && index >= d.from) return d.tail[index - d.from];
        return this.messages[index];
    }
    /** Its messages from `index` on (a copy), not reading them all where they're its last turn's. */
    messagesSince(index: number): Message[] {
        const d = this.digest;
        if (d && index >= d.from) return d.tail.slice(index - d.from);
        return this.messages.slice(index);
    }
    /** What's needed of its messages, while they're not read (see digest). */
    get historyDigest(): Readonly<MessagesDigest> | undefined {
        return this.digest;
    }
    /** Where its file was read to, if it doesn't write to it: its messages read later are read to there. */
    private readTo?: number;
    /** Those pushed while its messages weren't read (push): the same objects once they are, not copies read back. */
    private pushedUnread: Message[] = [];

    /** Read from its file, as reading all of it makes them. */
    private readMessages() {
        const count = this.digest?.count;
        const pushed = this.pushedUnread;
        // As the file has them: no repair of its own (this session made its own when it was read, or is making it).
        // Read first: a read that fails leaves the session as it was. One that doesn't write reads what it read then (a
        // peer's look at a session another process is writing to): not what's been written since.
        const inner = Session.read(this.file, false, true, false, this.persist ? undefined : this.readTo);
        const read = inner.loadedMessages;
        this.digest = undefined;
        this.pushedUnread = [];
        if (read.length === count && pushed.length) read.splice(read.length - pushed.length, pushed.length, ...pushed);
        this.loadedMessages = read;
        // Its lines, for the runtime opening it in this same task (readSegments), as a whole read leaves them.
        const lines = inner.takeLoadedLines();
        if (lines) {
            this.loadedLines = lines;
            queueMicrotask(() => (this.loadedLines = undefined));
        }
    }
    /** Its messages are most of its file: a checkpoint keeps a digest of them in their place (Session.read). */
    private digestible = false;
    /**
     * Its messages, read to build its turns or from a checkpoint that has them, let go of now that its turns are built:
     * a digest in their place, as a session opened from a checkpoint with one has, and they're read again from its file
     * when they're asked for. Only where the file has all of them (it writes to it). Also where they're less than half
     * of it (no digest in its checkpoint): pasted images are most of what a session holds, and one whose file was more
     * than half lines no longer in the conversation (rewound) kept 29 MB of them in the server while it was open; read
     * again, its 33 MB file took 15-20 ms.
     */
    letGoOfMessages(): boolean {
        // Not while saving fails: the file hasn't all of them.
        if (!this.persist || this.unsaved || this.digest || this.loadedLines || this.pushedUnread.length) return false;
        this.digest = digestOf(this.loadedMessages);
        this.loadedMessages = [];
        return true;
    }
    fastMode?: boolean;
    /** The speed the file has (a chat from before speeds were saved has it only in memory, until one is chosen). */
    private savedFastMode?: boolean;
    model?: string;
    /** CLI account selections. Missing records in old sessions mean Default. */
    accounts: Record<string, string> = {};
    title?: string;
    /** The latest compaction summary (/summary). */
    summary?: string;
    /** Its file's segments: one, and one more after each compaction (as readSegments makes them). */
    segments = 1;
    /** Its last compaction kept the prompt under way (it goes on in the segment after: Segment.kept). */
    lastCompactKept = false;
    /** USD spent in this session (estimates included). */
    cost = 0;
    /** Some usage had no known price, so `cost` leaves it out (it isn't free). */
    costUnknown = false;
    usageByModel = new Map<string, { usage: Usage; cost: number; unknown?: boolean }>();
    /** Ephemeral sub-agents retain individual records so folding preserves model and billing. */
    readonly usageRecords: { model: string; usage: Usage; cost: number; unknown: boolean }[] = [];
    /** Agent backends' own sessions, by provider. */
    backends = new Map<string, BackendSession>();
    /** Plans presented, oldest first (the last few). */
    plans: PresentedPlan[] = [];
    planLinks: PlanLink[] = [];
    /** Tasks its agent suggested, by id, oldest first (src/agent/suggestions.ts). */
    suggestions = new Map<string, SuggestionRecord>();
    /** Suggested tasks the user tagged here, as "session#id". */
    tagged = new Set<string>();
    /** The other worktree of its repository the agent works in now (setWorkdir), as last written; unset in the session's own folder. */
    workdir?: string;
    /** The worktrees its calls made (addMade), in the order it made them. */
    made: { path: string; at: number }[] = [];
    /** Its earlier calls were matched with the worktrees made then (setMadeScanned). */
    madeScanned = false;
    /** Where each native thread lives (its home, and that home's history), separate from the public resume map. */
    private backendPlaces = new Map<string, AccountPlace>();
    /** Native threads set aside for their places (ParkedBackend). */
    private parked: ParkedBackend[] = [];
    /** How turns of the current history ended, where the messages don't say (see TurnNotice). */
    notices: TurnNotice[] = [];
    /** Each switch notice recordSwitch wrote, to its run: the switches merged into one line (in memory only). */
    private switchRuns = new WeakMap<TurnNotice, object>();
    /** The Claude Code or Codex session this one was imported from. */
    imported?: ImportRecord;
    /** Durable schedules as last saved (src/agent/schedule.ts), for restoring when it's opened again. */
    schedules: ScheduledJob[] = [];
    private savedSchedules = "[]";
    /** Its background tasks as the log has them, by id (src/agent/background.ts). A fork doesn't take them. */
    readonly backgroundTasks = new Map<string, BackgroundTaskInfo>();
    /** Background tasks' reports the agent hasn't been given, by reportKey. A fork doesn't take them. */
    readonly heldReports = new Map<string, string>();
    /** Those of them on their way into a message of the history: told once it's stored (reportsStored). */
    readonly takenReports = new Set<string>();
    /** The /goal still set when the session was last written (src/agent/goal.ts). */
    goal?: GoalRecord;
    /**
     * The session a sub-agent runs for. Its own isn't saved, so the backend
     * sessions it starts are recorded in that one: they're Cavvy's, not
     * conversations to pick up from the CLI.
     */
    runsFor?: Session;
    /** Context from SessionStart hooks, sent with the next prompt (never saved). */
    hookContext: string[] = [];
    /** Files SessionStart hooks asked FileChanged to watch (never saved). */
    hookWatchPaths?: string[];
    /** SessionStart hooks still running: a turn waits for them, for their context and watch paths. */
    hooksStarting?: Promise<void>;
    private subagentRuns = new Set<string>();
    private file: string;
    private persist: boolean;
    private strictWrites: boolean;

    constructor(meta: SessionMeta, opts: { persist?: boolean; file?: string; strictWrites?: boolean } = {}) {
        this.meta = meta;
        this.persist = opts.persist ?? true;
        this.strictWrites = opts.strictWrites ?? false;
        this.file = opts.file ?? join(projectStateDir(meta.cwd), `${meta.id}.jsonl`);
    }

    static create(cwd: string, opts: { persist?: boolean; system?: string; strictWrites?: boolean } = {}): Session {
        const s = new Session({ id: newSessionId(), cwd, createdAt: Date.now(), version: APP_VERSION, system: opts.system }, opts);
        for (const provider of ["claude-code", "codex"]) s.setAccount(provider, defaultAccount(provider));
        return s;
    }

    /**
     * A separate conversation keeps its selected homes, but cannot share a mutable native thread.
     * `shareBackends`: its agent backends' sessions are forked natively (--fork-session, thread/fork) on
     * their next turn instead, never continued in place; the caller holds the original for as long as the
     * copy may fork from it, so the native sessions don't move on under it.
     */
    fork(opts: { persist?: boolean; shareBackends?: boolean } = {}): Session {
        const copy = Session.create(this.meta.cwd, { persist: opts.persist, system: this.meta.system });
        for (const provider of ["claude-code", "codex"]) copy.setAccount(provider, this.accountId(provider));
        if (this.model) copy.setModel(this.model);
        if (this.fastMode !== undefined) copy.setFastMode(this.fastMode);
        if (this.title) copy.setTitle(this.title);
        // Where the conversation was: the copy goes on there (its agent CLI's forked thread does too).
        if (this.workdir) copy.setWorkdir(this.workdir);
        if (this.summary !== undefined) copy.compact(this.summary, []);
        for (const message of this.messages) copy.push(structuredClone(message));
        if (opts.shareBackends) for (const [provider, b] of this.backends) {
            if (!canShare(provider, b)) continue;
            const place = this.backendPlaces.get(provider);
            copy.backends.set(provider, { ...b, fork: true });
            if (place) copy.backendPlaces.set(provider, place);
            copy.write({ t: "backend", provider, ...b, fork: true, ...placeFields(place) });
        }
        if (opts.shareBackends) for (const p of this.parked) if (canShare(p.provider, p.session)) copy.park(p.provider, p.place, { ...p.session, fork: true });
        for (const notice of this.notices) {
            copy.notices.push({ ...notice });
            copy.write({ t: "notice", ...notice });
        }
        return copy;
    }

    get path(): string {
        return this.file;
    }

    get persisted(): boolean {
        return this.persist;
    }

    /** When it last did work, as its file says (worked lines); undefined for one from before they were written. */
    workedAt?: number;
    /** Its file's time when it was loaded, before loading repaired anything: when one from before last worked. */
    writtenAt?: number;
    private savedWorkedAt?: number;

    /**
     * It did work at `at` (a turn, the person's shell command, a compaction they asked for). The sidebar goes by this,
     * not by when the file was last written: opening a session can repair it, and idle compaction, a rename or its
     * schedules write to it too. While it works, a line a minute at most; `now`: this one goes down at once (a turn's
     * start and end). The last is saved when it's let go.
     */
    worked(at = Date.now(), now = false) {
        if (this.workedAt === undefined || at > this.workedAt) this.workedAt = at;
        if (now || this.savedWorkedAt === undefined || this.workedAt - this.savedWorkedAt >= WORKED_EVERY_MS) this.saveWorked();
    }

    private saveWorked() {
        if (this.workedAt === undefined || this.workedAt === this.savedWorkedAt) return;
        const at = this.workedAt;
        this.savedWorkedAt = at;
        this.write({ t: "worked", at });
    }

    /**
     * Done writing it (another session took its place, or it was closed):
     * another process may open it now. Anything this copy is still asked to
     * write (a title arriving late, say) is dropped.
     */
    release() {
        this.saveWorked();
        // What waited for room (a full disk) goes down now if it can: no later write will take it.
        if (this.failing) this.write();
        this.stopRetry();
        this.released = true;
        if (!this.holding) return;
        this.holding = false;
        letGo(this.file);
    }

    /** release() was called: this copy writes nothing more. */
    get isReleased(): boolean {
        return this.released;
    }

    private claim() {
        if (this.holding) return;
        hold(this.file);
        this.holding = true;
    }

    /** This object has claimed the file (see hold()). */
    private holding = false;
    private released = false;
    private started = false;
    /** Lines held back until the first message, so idle launches leave no file. */
    private pending: Line[] = [];
    /** An append failed, maybe half way: the next one starts on a line of its own (blank lines are skipped on load). */
    private torn = false;
    /** Saving failed, and hasn't worked since. */
    private failing = false;
    /** Saving fails, and something waits to be saved: lost if Cavvy quits now. */
    get unsaved(): boolean {
        return this.failing && this.pending.length > 0;
    }
    /** Told when saving stops working (and why), and when it works again (undefined). */
    onSaving?: (error: Error | undefined) => void;
    /** While saving fails: what waits is tried again, so room made while the session is idle saves it. */
    private retry?: ReturnType<typeof setTimeout>;

    private stopRetry() {
        if (this.retry) clearTimeout(this.retry);
        this.retry = undefined;
    }

    /** Whether it's on disk now. Without a line: what waits (saving failed) is written, if it can be now. */
    private write(line?: Line): boolean {
        if (!this.persist || this.released) return false;
        if (!line && !this.pending.length) return true;
        if (!this.started && line?.t !== "msg" && !existsSync(this.file)) {
            if (line) this.pending.push(line);
            return false;
        }
        // One from before worked lines, written to for something else (a repair, a rename): when it last worked goes first,
        // or the sidebar would take this write's time for it.
        if (line && line.t !== "worked" && this.workedAt === undefined && this.writtenAt !== undefined) {
            this.workedAt = this.savedWorkedAt = this.writtenAt;
            this.pending.push({ t: "worked", at: this.writtenAt });
        }
        const lines = [...this.pending.splice(0), ...(line ? [line] : [])];
        let saved = 0;
        try {
            if (!this.started) {
                ensureDir(projectStateDir(this.meta.cwd));
                this.claim();
                if (!existsSync(this.file)) {
                    appendFileSync(this.file, redactedJson({ t: "meta", ...this.meta }) + "\n", { mode: 0o600 });
                    chmodSync(this.file, 0o600);
                }
                this.started = true;
            }
            // A line at a time: where one fails (a full disk), it and the ones after are written with the next, in order,
            // and none twice. Not joined to what a failed one left, or both would be unreadable.
            for (; saved < lines.length; saved++) {
                appendFileSync(this.file, (this.torn ? "\n" : "") + redactedJson(lines[saved]!) + "\n");
                this.torn = false;
                noteSessionWrite(this.file);
            }
            if (this.failing) {
                this.failing = false;
                this.stopRetry();
                this.onSaving?.(undefined);
            }
            return true;
        } catch (error) {
            // Imports must stop on a failed write before recording completion.
            if (this.strictWrites) throw error;
            // The session keeps working in memory; what isn't saved goes with the next write.
            this.torn = true;
            this.pending.unshift(...lines.slice(saved));
            if (!this.failing) {
                this.failing = true;
                this.onSaving?.(error as Error);
            }
            this.stopRetry();
            this.retry = setTimeout(() => {
                this.retry = undefined;
                this.write();
            }, savingRetry.ms);
            this.retry.unref?.();
            return false;
        }
    }

    /** Saves the durable ones of these jobs, when they changed. */
    setSchedules(jobs: ScheduledJob[]) {
        // What it is, not how it's going: a line per change, not per run (a recurring job's next run comes from its cron).
        const durable = jobs.filter((j) => j.durable).map(({ due: _due, dueAt: _dueAt, runs: _runs, lastRunAt: _last, nextAt, ...j }) => ({ ...j, runs: 0, ...(j.recurring ? {} : { nextAt }) }));
        const text = JSON.stringify(durable);
        if (text === this.savedSchedules) return;
        this.savedSchedules = text;
        this.schedules = durable;
        this.write({ t: "schedules", jobs: durable });
    }

    /** Keep a background task's state in the log (SessionBackground.persist decides when). */
    recordBackgroundTask(task: BackgroundTaskInfo) {
        this.backgroundTasks.set(task.id, { ...task });
        this.write({ t: "bgtask", task });
    }

    /** Keep a background task's report until the agent has it: it outlives the agent, the session's closing and Cavvy's. */
    holdReport(task: { id: string; startedAt: number }, text: string) {
        text = redact(text);
        this.heldReports.set(reportKey(task), text);
        this.write({ t: "report", id: task.id, at: task.startedAt, text });
    }

    /** The message with the reports taken for it is in the history: they're told. */
    reportsStored() {
        for (const key of this.takenReports) this.reportTold(key);
        this.takenReports.clear();
    }

    /** The agent has the report (reportKey). */
    reportTold(key: string) {
        if (!this.heldReports.delete(key)) return;
        const i = key.lastIndexOf("@");
        this.write({ t: "report", id: key.slice(0, i), at: Number(key.slice(i + 1)), told: true });
    }

    setSystem(system: string) {
        this.meta.system = system;
    }

    /** Store a message (redacted); returns the stored copy. */
    push<M extends Message>(m: M): M {
        m = redactMessage(m) as M;
        // Not read yet: put on its digest, once its file has it (they're read from there when they're asked for).
        if (this.digest) {
            if (this.write({ t: "msg", m })) {
                this.digest = digestWith(this.digest, m);
                this.pushedUnread.push(m);
                return m;
            }
            this.messages.push(m);
            return m;
        }
        this.messages.push(m);
        this.write({ t: "msg", m });
        return m;
    }

    // Re-choosing what it already has writes nothing: a line per pick would only repeat it.
    setFastMode(enabled: boolean) {
        this.fastMode = enabled;
        if (this.savedFastMode === enabled) return;
        this.savedFastMode = enabled;
        this.write({ t: "fastMode", enabled });
    }

    setModel(ref: string) {
        if (this.model === ref) return;
        this.model = ref;
        this.write({ t: "model", model: ref });
    }

    /** A named instance of a CLI runs on the account the session chose for that CLI. */
    accountId(provider: string): string {
        return this.accounts[baseCli(provider)] ?? "default";
    }

    /**
     * Switch the CLI account. The native thread stays only when the new account's CLI can resume it (its home
     * shares the thread's history: continuesIn); otherwise it's parked for its place (ParkedBackend), and the one
     * parked for the new account's place, if any, is taken up again. With none, the next turn starts a new one with
     * the conversation as context. False when it's the account already.
     */
    setAccount(provider: string, id: string): boolean {
        provider = baseCli(provider);
        if (this.accountId(provider) === id) return false;
        let place: AccountPlace | undefined;
        try { place = accountPlace(provider, id); } catch { /* not resolvable now: a new thread */ }
        // Every named instance signs in with the same CLI account. Each
        // keeps its own native thread, including ones parked on a prior switch.
        const threads = new Set([...this.backends.keys(), ...this.parked.map((p) => p.provider)]);
        for (const key of threads) {
            if (baseCli(key) !== provider) continue;
            if (this.backends.has(key) && !this.continuesIn(key, place, id)) this.parkBackend(key);
            this.unpark(key, place);
        }
        this.accounts[provider] = id;
        this.write({ t: "account", provider, id });
        return true;
    }

    setGoal(goal: GoalRecord | null) {
        if (!goal && !this.goal) return;
        this.goal = goal ?? undefined;
        this.write({ t: "goal", goal });
    }

    /**
     * On disk now, before any message: its first line, and what waited for one (its title). For a session kept with
     * nothing said in it yet (a suggested task whose first prompt a hook refused, back in its composer). False when it
     * can't be (not saved, released, or the write failed).
     */
    keepFile(): boolean {
        if (!this.persist || this.released) return false;
        if (!this.started) {
            try {
                ensureDir(projectStateDir(this.meta.cwd));
                this.claim();
                if (!existsSync(this.file)) {
                    appendFileSync(this.file, redactedJson({ t: "meta", ...this.meta }) + "\n", { mode: 0o600 });
                    chmodSync(this.file, 0o600);
                }
                this.started = true;
            } catch {
                return false;
            }
        }
        return this.write();
    }

    setTitle(title: string) {
        this.title = title;
        this.write({ t: "title", title });
    }

    /** The agent moved to another worktree (`path`), or back to the session's own folder (undefined). Written only when it changes. */
    setWorkdir(path: string | undefined) {
        if (this.workdir === path) return;
        this.workdir = path;
        this.write({ t: "workdir", path: path ?? null });
    }

    /** Its calls made the worktree at `path` (made at `at`, ms). Written once. */
    addMade(path: string, at: number) {
        if (this.made.some((m) => m.path === path && m.at === at)) return;
        this.made.push({ path, at });
        this.write({ t: "made", path, at });
    }

    /** A worktree it had on record isn't one it made after all (another session did: worktree-owners.ts). */
    dropMade(path: string, at: number) {
        const kept = this.made.filter((m) => !(m.path === path && m.at === at));
        if (kept.length === this.made.length) return;
        this.made = kept;
        this.write({ t: "unmade", path, at });
    }

    /** Its earlier calls were matched with the worktrees made while they ran: not again. */
    setMadeScanned() {
        if (this.madeScanned) return;
        this.madeScanned = true;
        this.write({ t: "madeScanned" });
    }

    /** Keep a note of how the current turn ended (redacted, like everything written), with what it is (NoticeData). */
    recordNotice(level: TurnNotice["level"], text: string, extra: { details?: string[] } & NoticeData = {}): TurnNotice {
        // What it shows: the data's text, if it has one (as a live notice: history.liveNotice).
        const { details, text: shown, ...data } = extra;
        const n: TurnNotice = { index: this.messageCount, level, text: redact(shown ?? text), at: Date.now(), ...(details?.length ? { details: details.map((d) => redact(d)) } : {}), ...redactedData(data) };
        addNotice(this.notices, n);
        this.write({ t: "notice", ...n });
        return n;
    }

    /**
     * An account switch (#426). With no message since a switch on the same CLI, it's one notice with that one, the
     * latest: who and how are this switch's, and every task the run stopped stays said. `merged`: it took that
     * notice's place (as reading the file back does).
     */
    recordSwitch(a: NoticeAccount): { notice: TurnNotice; merged: boolean } {
        const last = this.notices.at(-1);
        const prev = last && mergesWith(last, a.provider, this.messageCount) ? last : undefined;
        const all = [...(prev?.account?.stopped ?? []), ...(a.stopped ?? [])];
        const { stopped: _had, ...who } = a;
        const account: NoticeAccount = { ...who, ...(all.length ? { stopped: all } : {}) };
        const notice = this.recordNotice("info", accountNoticeText(account), { account });
        this.switchRuns.set(notice, (prev && this.switchRuns.get(prev)) || {});
        return { notice, merged: Boolean(prev) };
    }

    /**
     * The background tasks a switch's restart stopped, said once the restart is done. Under the switch's line while
     * it's still the latest with no message since (`origin`, or a switch merged into it): that line, with them. Else
     * (a message came since, another notice, or no line: `origin` undefined) a line of their own, which switches
     * nothing: the tasks never say a switch that isn't the latest, and a reopened session reads them the same.
     */
    recordStopped(origin: TurnNotice | undefined, stopped: NoticeStopped): { notice: TurnNotice; merged: boolean } {
        const last = this.notices.at(-1);
        const run = origin && this.switchRuns.get(origin);
        if (run && last?.account && this.switchRuns.get(last) === run && mergesWith(last, stopped.provider, this.messageCount)) {
            const account: NoticeAccount = { ...last.account, stopped: [...(last.account.stopped ?? []), ...stopped.tasks] };
            const notice = this.recordNotice("info", accountNoticeText(account), { account });
            this.switchRuns.set(notice, run);
            return { notice, merged: true };
        }
        return { notice: this.recordNotice("info", stoppedText(stopped.tasks), { stopped }), merged: false };
    }

    /** `unknown`: no price is known for it (`cost` is then 0, which doesn't mean free). */
    recordUsage(model: string, usage: Usage, cost: number, unknown = false) {
        this.accumulate(model, usage, cost, unknown);
        if (!this.persist) this.usageRecords.push({ model, usage: { ...usage }, cost, unknown });
        this.write({ t: "usage", usage, cost, model, at: Date.now(), ...(unknown ? { unknown: true as const } : {}) });
    }

    private accumulate(model: string, usage: Usage, cost: number, unknown: boolean) {
        this.cost += cost;
        if (unknown) this.costUnknown = true;
        const cur: { usage: Usage; cost: number; unknown?: boolean } = this.usageByModel.get(model) ?? { usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }, cost: 0 };
        if (unknown) cur.unknown = true;
        cur.usage.inputTokens += usage.inputTokens;
        cur.usage.outputTokens += usage.outputTokens;
        cur.usage.cacheReadTokens = (cur.usage.cacheReadTokens ?? 0) + (usage.cacheReadTokens ?? 0);
        cur.usage.cacheWriteTokens = (cur.usage.cacheWriteTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
        if (usage.webSearchRequests) cur.usage.webSearchRequests = (cur.usage.webSearchRequests ?? 0) + usage.webSearchRequests;
        cur.cost += cost;
        this.usageByModel.set(model, cur);
    }

    /** Record a completed import, after its messages and native backend session. */
    setImported(rec: ImportRecord) {
        this.imported = rec;
        this.write({ t: "import", ...rec });
    }

    /** Where the native thread was stored as living, even if the account's configured folder has changed. */
    backendPlace(provider: string): AccountPlace | undefined {
        return this.backendPlaces.get(provider);
    }

    /**
     * Whether the native thread can go on in `place` (the AccountPlace of `account`): the home it was made or last
     * run in, or another whose CLI finds the same transcripts (the same history folder). A line from before
     * histories were recorded has only its home: that home's history now stands for it. One with no home at all
     * predates accounts, so it's Default's.
     */
    private continuesIn(provider: string, place: AccountPlace | undefined, account: string): boolean {
        const bound = this.backendPlaces.get(provider);
        if (!bound) return account === "default";
        return findsIn(provider, bound, place);
    }

    /**
     * The native thread to resume in `place` (the session's account's now). A removed/re-added account, or a changed
     * Default home, whose CLI can't find the thread doesn't inherit it: it's parked for its own place, and the one
     * parked for `place`, if any, is taken up instead.
     */
    backendSession(provider: string, place: AccountPlace | undefined): BackendSession | undefined {
        if (this.backends.has(provider) && !this.continuesIn(provider, place, this.accountId(provider))) this.parkBackend(provider);
        this.unpark(provider, place);
        return this.backends.get(provider);
    }

    /** The native threads parked for their places (all providers' when none is given), oldest first. */
    parkedBackends(provider?: string): readonly ParkedBackend[] {
        return this.parked.filter((p) => provider === undefined || p.provider === provider);
    }

    /**
     * Set the session's native thread aside, parked for its place. One with no place saved is Default's (it predates
     * accounts): parked for Default's home now, while the session is on Default; otherwise it's forgotten, as it was
     * before threads were parked. Written before the thread is let go, so a torn write can't lose it (read keeps one).
     */
    private parkBackend(provider: string) {
        const cur = this.backends.get(provider);
        if (!cur) return;
        let place = this.backendPlaces.get(provider);
        if (!place && this.accountId(provider) === "default") {
            try { place = accountPlace(provider, "default"); } catch { /* not resolvable now: forgotten */ }
        }
        if (place) this.park(provider, place, cur);
        this.forgetBackendSession(provider);
    }

    /** Keep `session` parked for `place`, in place of one parked where the same CLI history is (it's the later). */
    private park(provider: string, place: AccountPlace, session: BackendSession) {
        for (const p of this.parked.filter((p) => p.provider === provider && (findsIn(provider, p.place, place) || findsIn(provider, place, p.place)))) this.dropParked(p);
        const kept: ParkedBackend = { provider, place, session: { ...session } };
        this.parked.push(kept);
        this.writeParked(kept);
    }

    private writeParked(p: ParkedBackend): boolean {
        return this.write({ t: "parked", provider: p.provider, ...p.session, folder: p.place.folder, ...(p.place.history ? { history: p.place.history } : {}) });
    }

    private dropParked(p: ParkedBackend) {
        this.parked = this.parked.filter((x) => x !== p);
        this.write({ t: "parked", provider: p.provider, id: null, folder: p.place.folder });
    }

    /**
     * With no native thread for `provider`, take up the one parked for a place whose CLI finds it from `place`: as it
     * was, its cursor where it was (the next prompt carries what it missed since), its place where it lives (a turn
     * records the home it then runs in). Written before the parked one is dropped, as parkBackend.
     */
    private unpark(provider: string, place: AccountPlace | undefined) {
        if (this.backends.has(provider)) return;
        const found = this.parked.find((p) => p.provider === provider && findsIn(provider, p.place, place));
        if (!found) return;
        this.backends.set(provider, { ...found.session });
        this.backendPlaces.set(provider, found.place);
        this.write({ t: "backend", provider, ...found.session, ...placeFields(found.place) });
        this.dropParked(found);
    }

    /** A fork is to share this parked thread too (markBackendForked). False if that couldn't be saved. */
    markParkedForked(p: ParkedBackend): boolean {
        if (!this.parked.includes(p) || !canShare(p.provider, p.session)) return false;
        p.session = { ...p.session, fork: true };
        return this.writeParked(p);
    }

    /**
     * The backend session's id and place. `unsent` (BackendSession.unsent) is written with the place when given
     * (an adopted turn moving it, in one line); otherwise what it wasn't sent stays, whatever the id: a native fork
     * or a compaction continues a session that never saw it either. Only a prompt that carried it takes it away
     * (consumeBackendUnsent); forgetting the session (a fresh one is sent everything) drops it.
     */
    setBackendSession(provider: string, id: string, synced: number, place = this.backendPlaces.get(provider), unsent?: string, canFork?: boolean) {
        const cur = this.backends.get(provider);
        const kept = unsent ?? cur?.unsent;
        const supported = canFork ?? (cur?.id === id ? cur.canFork : undefined);
        if (cur?.id === id && cur.synced === synced && cur.canFork === supported && samePlace(place, this.backendPlaces.get(provider)) && (cur.unsent ?? "") === (kept ?? "")) return;
        if (cur?.id !== id) this.runsFor?.recordSubagentRun(provider, id);
        // Still the shared one (the backend never answered with its fork): it stays shared.
        const fork = cur?.id === id && cur.fork ? { fork: true } : {};
        const carried = kept ? { unsent: kept } : {};
        const session = { id, synced, ...fork, ...carried, ...(supported !== undefined ? { canFork: supported } : {}) };
        this.backends.set(provider, session);
        if (place) this.backendPlaces.set(provider, place);
        this.write({ t: "backend", provider, ...session, ...placeFields(this.backendPlaces.get(provider)) });
        // As a load reads that line: the session's thread isn't also parked.
        this.parked = this.parked.filter((p) => p.provider !== provider || p.session.id !== id);
    }

    /** What the backend session wasn't sent of the conversation before its place (BackendSession.unsent); none: nothing. */
    setBackendUnsent(provider: string, unsent: string | undefined) {
        const cur = this.backends.get(provider);
        if (!cur || (cur.unsent ?? "") === (unsent ?? "")) return;
        const { unsent: _, ...rest } = cur;
        const next = unsent ? { ...rest, unsent } : rest;
        this.backends.set(provider, next);
        this.write({ t: "backend", provider, ...next, ...placeFields(this.backendPlaces.get(provider)) });
    }

    /** A prompt carrying `sent` (what was waiting) reached the backend: it's sent, unless something newer waits now. */
    consumeBackendUnsent(provider: string, sent: string) {
        if (this.backends.get(provider)?.unsent === sent) this.setBackendUnsent(provider, undefined);
    }

    /** A fork is to share this backend session: from now on it's only forked, never continued in place. False if that couldn't be saved. */
    markBackendForked(provider: string): boolean {
        const cur = this.backends.get(provider);
        if (!cur || !canShare(provider, cur)) return false;
        this.backends.set(provider, { ...cur, fork: true });
        return this.write({ t: "backend", provider, ...cur, fork: true, ...placeFields(this.backendPlaces.get(provider)) });
    }

    addPlan(id: string, text: string): PresentedPlan {
        // Redact before truncating: cutting a secret in half can hide it from the redactor.
        const plan = { id, text: redact(text).slice(0, PLAN_MAX_CHARS), at: Date.now() };
        this.plans = [...this.plans.filter((p) => p.id !== id), plan].slice(-PLANS_KEPT);
        this.write({ t: "plan", ...plan });
        return plan;
    }

    addPlanLink(link: PlanLink) {
        this.planLinks = [...this.planLinks, link].slice(-PLANS_KEPT);
        this.write({ t: "planLink", link });
    }

    /** A suggestion made now: where it is in the history (a rewind past it takes it away). */
    suggestionAt(): { seg: number; msg: number } {
        return { seg: this.segments, msg: this.messageCount };
    }

    /** Keep a suggestion as it is now. */
    setSuggestion(r: SuggestionRecord) {
        keepSuggestion(this.suggestions, r);
        this.write({ t: "suggestion", s: r });
    }

    /** The user tagged these suggested tasks ("session#id") in a message here. */
    addTagged(keys: readonly string[]) {
        const fresh = keys.filter((k) => !this.tagged.has(k));
        if (!fresh.length) return;
        for (const k of fresh) this.tagged.add(k);
        this.write({ t: "tagged", keys: fresh });
    }

    /** A sub-agent's backend session (passed up to the session that's saved). */
    recordSubagentRun(provider: string, id: string) {
        const k = `${provider}:${id}`;
        if (this.subagentRuns.has(k)) return;
        this.subagentRuns.add(k);
        this.write({ t: "subagent", provider, id });
        this.runsFor?.recordSubagentRun(provider, id);
    }

    forgetBackendSession(provider: string) {
        this.backendPlaces.delete(provider);
        if (!this.backends.delete(provider)) return;
        this.write({ t: "backend", provider, id: null });
    }

    /**
     * A backend session that saw messages from `count` on can't continue a history cut back to `count`, parked or not.
     * One that saw no further keeps its cursor: the next prompt carries what it missed of what's left.
     */
    private dropBackendsAfter(count: number) {
        for (const [p, b] of this.backends) if (b.synced > count) {
            this.backends.delete(p);
            this.backendPlaces.delete(p);
        }
        this.parked = this.parked.filter((p) => p.session.synced <= count);
    }

    /**
     * Keep only the first `count` messages (/rewind). Recorded as a line, like
     * a compaction, rather than by rewriting the file: an append can't lose
     * what's already saved if it's cut short (a torn line is ignored on load),
     * nothing else in the file (usage and cost, titles) has to be copied over,
     * and nothing written meanwhile by another process on this session is lost.
     */
    rewind(count: number) {
        this.messages = this.messages.slice(0, count);
        this.notices = noticesUpTo(this.notices, count);
        this.dropBackendsAfter(count);
        this.write({ t: "rewind", count });
        // Suggested after what's kept: gone with the call that made it (a line each, read after the rewind's).
        for (const r of rewoundAway(this.suggestions.values(), this.segments, count)) this.setSuggestion({ ...r, state: "withdrawn" });
    }

    /**
     * Take message `index` out (a steer its backend never took: TurnSink.undelivered). One line, so a write cut short
     * (a torn last line, skipped on load) leaves the history as it was, never short of what came after it.
     */
    withdraw(index: number) {
        if (!this.unsay(index)) return;
        this.write({ t: "withdraw", index });
    }

    /** As a withdraw line reads: the message goes, and what counted past it (notices, backends' places) moves back one. */
    private unsay(index: number): boolean {
        if (!Number.isInteger(index) || index < 0 || index >= this.messages.length) return false;
        this.messages.splice(index, 1);
        this.notices = this.notices.map((n) => (n.index > index ? { ...n, index: n.index - 1 } : n));
        for (const r of this.suggestions.values()) if (r.seg === this.segments && r.msg > index) r.msg--;
        for (const [p, b] of this.backends) if (b.synced > index) this.backends.set(p, { ...b, synced: b.synced - 1 });
        this.parked = this.parked.map((p) => (p.session.synced > index ? { ...p, session: { ...p.session, synced: p.session.synced - 1 } } : p));
        return true;
    }

    /**
     * `model` refused a request for these messages' images: from now on it's
     * sent them without, here and in a resumed or forked copy (the mark is on
     * the message). Another model is still sent them, and the images stay.
     */
    refuseImages(messages: Message[], model: string) {
        const indexes = messages.map((m) => this.messages.indexOf(m)).filter((i) => i >= 0);
        for (const i of indexes) markRefused(this.messages[i]!, model);
        if (indexes.length) this.write({ t: "imagesRefused", model, indexes });
    }

    /** Replace history with a compacted version. Backend sessions start over from the summary. `kept`: `messages` ends with the last message before. */
    compact(summary: string, messages: Message[], idle = false, kept = false) {
        this.messages = [];
        this.notices = [];
        this.backends.clear();
        this.backendPlaces.clear();
        this.parked = [];
        this.summary = summary;
        this.write({ t: "compact", summary, ...(idle ? { idle: true as const } : {}), ...(kept ? { kept: true as const } : {}) });
        this.segments++;
        this.lastCompactKept = kept;
        for (const m of messages) this.push(m);
    }

    /** `persist: false`: read only; nothing is written to the file, not even the repair of a crash's dangling tool call. */
    static load(file: string, opts: { persist?: boolean } = {}): Session {
        // Claimed before it's read, so what's read has everything the process
        // that had it open wrote (and nothing is written under that process).
        hold(file);
        try {
            const s = Session.read(file, opts.persist ?? true);
            s.holding = true;
            return s;
        } catch (e) {
            letGo(file);
            throw e;
        }
    }

    /**
     * Read only, without claiming it: another session's agent reading this one (src/agent/peers.ts). What a process that
     * has it open is still writing may be missing; nothing is ever written.
     */
    static peek(file: string): Session {
        return Session.read(file, false);
    }

    /** What it is, as read from its file (Session.read): its checkpoint's state (readCheckpoint). */
    /** `digested`: with a digest of its messages in their place (digestOf), not them. */
    private toState(digested = false): SessionState {
        const digest = this.digest ?? (digested ? digestOf(this.loadedMessages) : undefined);
        return {
            meta: this.meta,
            ...(digest ? { digest } : { messages: this.loadedMessages }),
            notices: this.notices,
            backends: [...this.backends],
            backendPlaces: [...this.backendPlaces],
            parked: this.parked,
            summary: this.summary,
            segments: this.segments,
            lastCompactKept: this.lastCompactKept,
            model: this.model,
            fastMode: this.savedFastMode,
            title: this.title,
            workdir: this.workdir,
            made: this.made,
            madeScanned: this.madeScanned,
            goal: this.goal,
            plans: this.plans,
            planLinks: this.planLinks,
            suggestions: [...this.suggestions.values()],
            tagged: [...this.tagged],
            imported: this.imported,
            cost: this.cost,
            costUnknown: this.costUnknown,
            usageByModel: [...this.usageByModel],
            backgroundTasks: [...this.backgroundTasks],
            heldReports: [...this.heldReports],
            schedules: this.savedSchedules,
            accounts: this.accounts,
            workedAt: this.workedAt,
        };
    }

    /** As its checkpoint has it (toState), before what's been written since is read. */
    private restoreState(st: SessionState) {
        this.loadedMessages = st.messages ?? [];
        this.digest = st.digest;
        this.digestible = Boolean(st.digest);
        this.notices = st.notices;
        this.backends = new Map(st.backends);
        this.backendPlaces = new Map(st.backendPlaces);
        this.parked = st.parked;
        this.summary = st.summary;
        this.segments = st.segments;
        this.lastCompactKept = st.lastCompactKept;
        this.model = st.model;
        this.fastMode = this.savedFastMode = st.fastMode;
        this.title = st.title;
        this.workdir = st.workdir;
        // A checkpoint from before these were kept: none (its lines come after it, if any).
        this.made = st.made ?? [];
        this.madeScanned = st.madeScanned ?? false;
        this.goal = st.goal;
        this.plans = st.plans;
        this.planLinks = st.planLinks;
        // Missing from checkpoints written before suggestions were kept.
        this.suggestions = new Map((st.suggestions ?? []).map((r) => [r.id, r]));
        this.tagged = new Set(st.tagged ?? []);
        this.imported = st.imported;
        this.cost = st.cost;
        this.costUnknown = st.costUnknown;
        this.usageByModel = new Map(st.usageByModel);
        for (const [k, v] of st.backgroundTasks) this.backgroundTasks.set(k, v);
        // Missing from checkpoints written before reports were kept.
        for (const [k, v] of st.heldReports ?? []) this.heldReports.set(k, v);
        this.savedSchedules = st.schedules;
        this.schedules = JSON.parse(st.schedules) as ScheduledJob[];
        this.accounts = st.accounts;
        this.workedAt = this.savedWorkedAt = st.workedAt;
    }

    /** The lines just read from the file, until the end of the task that read them (takeLoadedLines). */
    private loadedLines?: readonly Line[];

    /** Those lines, left for takeLoadedLines (the runtime opening it): to look at without reading the file again. */
    peekLoadedLines(): readonly Line[] | undefined {
        return this.loadedLines;
    }

    /**
     * Those lines, kept for takeLoadedLines past this task (a fork's log written a slice at a time before the runtime
     * opens it): the function puts them back for the task it's called in.
     */
    keepLoadedLines(): () => void {
        const lines = this.loadedLines;
        return () => {
            if (!lines) return;
            this.loadedLines = lines;
            queueMicrotask(() => (this.loadedLines = undefined));
        };
    }

    /** The lines this session was just loaded from, once, while that's still the task that loaded it. */
    takeLoadedLines(): readonly Line[] | undefined {
        const lines = this.loadedLines;
        this.loadedLines = undefined;
        return lines;
    }

    /** `whole`: all of it, not from a checkpoint. `repair`: answer a tool call left without results (repairTail). */
    private static read(file: string, persist = true, whole = false, repair = true, upTo?: number): Session {
        const writtenAt = statSync(file).mtimeMs;
        // Read before, as it was up to a point: from there on (its checkpoint: readCheckpoint).
        const cp = whole ? undefined : readCheckpoint(file);
        let meta: SessionMeta | undefined = cp?.state.meta;
        const lines: Line[] = [];
        // Each message line's length: what a checkpoint would hold of it, about.
        const lineSizes = new WeakMap<Line, number>();
        const kept = new WeakMap<Message, number>();
        let empty = !cp;
        // Characters read, to set against bytes (a line's length is in characters: non-ASCII text is more bytes).
        let chars = 0;
        // A line at a time (lib eachLine): a session of any size, never all of it as one string.
        const { endsWithNewline, end } = eachLine(file, (raw) => {
            empty = false;
            chars += raw.length + 1;
            if (!raw.trim()) return;
            // A message: parsed when it's needed (most are before a compaction, and the session needs none of those).
            if (raw.startsWith(MSG_LINE)) {
                lines.push(lazyMessage(raw));
                lineSizes.set(lines[lines.length - 1]!, raw.length);
                return;
            }
            try {
                const l = JSON.parse(raw) as Line;
                if (l.t === "meta") meta = { id: l.id, cwd: l.cwd, createdAt: l.createdAt, version: l.version, system: l.system, ...(l.forkOf ? { forkOf: l.forkOf } : {}), ...(typeof l.startedBy === "string" ? { startedBy: l.startedBy } : {}), ...(typeof l.from === "string" ? { from: l.from } : {}), ...(typeof l.startedOn === "string" ? { startedOn: l.startedOn } : {}), ...(l.onBranch === true ? { onBranch: true as const } : {}), ...(validSuggestedBy(l.suggestedBy) ? { suggestedBy: l.suggestedBy } : {}), ...(l.sorts === true ? { sorts: true as const } : {}), ...(validWork(l.work) ? { work: l.work } : {}) };
                else lines.push(l);
            } catch {
                // a torn final line from a crash; ignore it
            }
        }, undefined, cp?.offset ?? 0, upTo);
        if (!meta) throw new Error(`Not a session file: ${file}`);
        // Read from a digest of its messages, and some changed since other than by adding one: all of it, as without one.
        if (cp?.state.digest && lines.some((l) => CHANGES_MESSAGES.has(l.t))) return Session.read(file, persist, true, repair, upTo);
        const s = new Session(meta, { file, persist });
        s.started = true;
        if (cp) s.restoreState(cp.state);
        if (!persist) s.readTo = end;
        // For the runtime opening it, in this same task (readSegments): the file isn't read and parsed again. Not kept
        // past it, or a session loaded for anything else would hold every line it ever had. (Read from a checkpoint,
        // they aren't all of them: readSegments reads the file.)
        if (!cp) {
            s.loadedLines = lines;
            queueMicrotask(() => (s.loadedLines = undefined));
        }
        for (const l of lines) if (l.t === "worked" && typeof l.at === "number" && Number.isFinite(l.at)) s.workedAt = Math.max(s.workedAt ?? -Infinity, l.at);
        // (And as of its checkpoint.)
        if (cp?.state.workedAt !== undefined) s.workedAt = Math.max(s.workedAt ?? -Infinity, cp.state.workedAt);
        // Never after the file was last written (a clock set back since): the listing counts on it (newestByWork).
        if (s.workedAt !== undefined) s.workedAt = Math.min(s.workedAt, writtenAt);
        s.savedWorkedAt = s.workedAt;
        s.writtenAt = writtenAt;
        // End a torn last line, or the next record appended would join it and
        // both would be unreadable on the following load. (Written through write(), so one from before worked lines
        // keeps its time.)
        if (persist && !empty && !endsWithNewline) {
            try {
                if (s.workedAt === undefined) appendFileSync(file, "\n" + redactedJson({ t: "worked", at: writtenAt }) + "\n");
                else appendFileSync(file, "\n");
                noteSessionWrite(file);
                s.workedAt ??= writtenAt;
                s.savedWorkedAt ??= writtenAt;
            } catch {
                // read-only file: nothing will be appended either
            }
        }
        // Before the last compaction: nothing it clears (the messages and all that's about them) is read.
        const lastCompact = lines.findLastIndex((l) => l.t === "compact");
        for (let i = 0; i < lines.length; i++) {
            const l = lines[i]!;
            if (i < lastCompact && CLEARED_BY_COMPACT.has(l.t)) continue;
            if (l.t === "msg") {
                const m = l.m as Message | undefined;
                // Added to its digest, read from one (digestWith: as a digest of them all).
                if (m && s.digest) s.digest = digestWith(s.digest, m);
                else if (m) {
                    s.messages.push(m);
                    kept.set(m, lineSizes.get(l) ?? 0);
                }
            }
            else if (l.t === "compact") {
                s.segments++;
                s.lastCompactKept = l.kept === true;
                s.messages = [];
                s.notices = [];
                s.backends.clear();
                s.backendPlaces.clear();
                s.parked = [];
                s.summary = l.summary;
            }
            else if (l.t === "rewind") {
                s.messages = s.messages.slice(0, l.count);
                s.notices = noticesUpTo(s.notices, l.count);
                s.dropBackendsAfter(l.count);
            }
            else if (l.t === "withdraw") s.unsay(l.index);
            else if (l.t === "notice") {
                const n = turnNotice(l);
                if (n) addNotice(s.notices, n);
            }
            else if (l.t === "backend") {
                if (typeof l.provider !== "string") continue;
                if (typeof l.id === "string" && l.id) s.backends.set(l.provider, { id: l.id, synced: typeof l.synced === "number" ? l.synced : s.messageCount, ...(l.fork === true ? { fork: true } : {}), ...(typeof l.canFork === "boolean" ? { canFork: l.canFork } : {}), ...(typeof l.unsent === "string" && l.unsent ? { unsent: l.unsent } : {}) });
                else s.backends.delete(l.provider);
                if (l.id && typeof l.folder === "string") s.backendPlaces.set(l.provider, { folder: l.folder, ...(typeof l.history === "string" && l.history ? { history: l.history } : {}) });
                else s.backendPlaces.delete(l.provider);
                // The thread is the session's again (taken up, or going on after a torn switch away): not parked.
                if (typeof l.id === "string" && l.id) s.parked = s.parked.filter((p) => p.provider !== l.provider || p.session.id !== l.id);
            }
            else if (l.t === "parked") {
                if (typeof l.provider !== "string" || typeof l.folder !== "string" || !l.folder) continue;
                // By its home: a later line there (the same thread moved, or none any longer) takes its place.
                s.parked = s.parked.filter((p) => p.provider !== l.provider || p.place.folder !== l.folder);
                if (typeof l.id === "string" && l.id) s.parked.push({
                    provider: l.provider,
                    place: { folder: l.folder, ...(typeof l.history === "string" && l.history ? { history: l.history } : {}) },
                    session: { id: l.id, synced: typeof l.synced === "number" ? l.synced : s.messageCount, ...(l.fork === true ? { fork: true } : {}), ...(typeof l.canFork === "boolean" ? { canFork: l.canFork } : {}), ...(typeof l.unsent === "string" && l.unsent ? { unsent: l.unsent } : {}) },
                });
            }
            else if (l.t === "account" && (l.provider === "claude-code" || l.provider === "codex") && validAccountId(l.id)) {
                // A thread with no home recorded is Default's (it predates accounts): another account's can't be it. One
                // with its home recorded stays: a switch that couldn't keep it wrote that first (setAccount), and the
                // next turn resumes it only where its CLI finds it (backendSession), so a torn write can't bind it to
                // another home's history.
                if (s.accountId(l.provider) !== l.id && !s.backendPlaces.has(l.provider)) {
                    s.backends.delete(l.provider);
                    s.backendPlaces.delete(l.provider);
                }
                s.accounts[l.provider] = l.id;
            }
            else if (l.t === "model") s.model = l.model;
            else if (l.t === "fastMode" && typeof l.enabled === "boolean") s.fastMode = s.savedFastMode = l.enabled;
            else if (l.t === "title") s.title = l.title;
            else if (l.t === "workdir") s.workdir = typeof l.path === "string" && l.path ? l.path : undefined;
            else if (l.t === "made" && typeof l.path === "string" && l.path && typeof l.at === "number" && !s.made.some((m) => m.path === l.path && m.at === l.at)) s.made.push({ path: l.path, at: l.at });
            else if (l.t === "unmade") s.made = s.made.filter((m) => !(m.path === l.path && m.at === l.at));
            else if (l.t === "madeScanned") s.madeScanned = true;
            else if (l.t === "goal") s.goal = validGoal(l.goal);
            else if (l.t === "imagesRefused" && typeof l.model === "string" && Array.isArray(l.indexes)) {
                for (const i of l.indexes) if (typeof i === "number" && s.messages[i]) markRefused(s.messages[i]!, l.model);
            }
            else if (l.t === "plan" && typeof l.id === "string" && typeof l.text === "string") s.plans = [...s.plans.filter((p) => p.id !== l.id), { id: l.id, text: l.text, at: typeof l.at === "number" ? l.at : 0 }].slice(-PLANS_KEPT);
            else if (l.t === "planLink" && validLink(l.link)) s.planLinks = [...s.planLinks, l.link].slice(-PLANS_KEPT);
            else if (l.t === "suggestion") {
                const r = validRecord(l.s);
                if (r) keepSuggestion(s.suggestions, r);
            }
            else if (l.t === "tagged" && Array.isArray(l.keys)) {
                for (const k of l.keys) if (typeof k === "string") s.tagged.add(k);
            }
            else if (l.t === "import" && typeof l.source === "string" && typeof l.id === "string") s.imported = { source: l.source, id: l.id, startedAt: l.startedAt, importedAt: l.importedAt, messages: l.messages, omitted: l.omitted };
            else if (l.t === "usage") s.accumulate(l.model, l.usage, l.cost, l.unknown === true);
            else if (l.t === "bgtask") {
                const task = validTask(l.task);
                if (task) s.backgroundTasks.set(task.id, task);
            }
            else if (l.t === "report" && typeof l.id === "string" && typeof l.at === "number") {
                const key = reportKey({ id: l.id, startedAt: l.at });
                if (typeof l.text === "string") s.heldReports.set(key, l.text);
                else s.heldReports.delete(key);
            }
            else if (l.t === "schedules" && Array.isArray(l.jobs)) {
                s.schedules = l.jobs.map(validJob).filter((j): j is ScheduledJob => Boolean(j));
                s.savedSchedules = JSON.stringify(s.schedules);
            }
        }
        // Read far past where it was read from before (or all of it): from here, next time. As it is now, read: what
        // happens to it from here (a repair below) is written to it, and read from it next time.
        // Not where its messages alone are more than it would be kept at: a session never compacted (a Claude Code one's)
        // has all of them, and making that checkpoint to throw it away was 18 ms of opening one of 100,000 items.
        // Where they are most of it, a digest of them in their place (toState): opened from it, they're read only when
        // they're asked for.
        const bytesPerChar = chars ? (end - (cp?.offset ?? 0)) / chars : 1;
        if (!s.digest && s.loadedMessages.reduce((n, m) => n + (kept.get(m) ?? 0), 0) * bytesPerChar * 0.9 > end * checkpointing.most) s.digestible = true;
        if (persist && endsWithNewline && end - (cp?.offset ?? 0) >= checkpointing.after) writeCheckpoint(file, end, s.toState(s.digestible));
        // A switch away torn between parking the thread and letting it go (parkBackend): it's the session's, once. Its
        // parked line is dropped in the file too (not when read only), or a forget or a rewind that ends the session's
        // copy, with nothing written about the thread in between, would leave that line to bring the thread back.
        for (const p of s.parked.filter((p) => s.backends.get(p.provider)?.id === p.session.id)) s.dropParked(p);
        if (repair) repairTail(s);
        return s;
    }
}

const TASK_KINDS = ["agent", "shell", "monitor", "workflow", "other"];
const TASK_STATUSES = ["running", "done", "failed", "stopped"];

/** A background task as read from disk, or undefined if it isn't one. */
/** A background task's report, by the task's id and start: ids start again with each Agent. */
export function reportKey(t: { id: string; startedAt: number }): string {
    return `${t.id}@${t.startedAt}`;
}

function validTask(t: unknown): BackgroundTaskInfo | undefined {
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

/** Marks a user message's images as refused by `model` (see Session.refuseImages). */
/**
 * A session as read from its file up to `offset` (Session.read), kept beside it (state/<id>.json) so it's read from
 * there next time: a long session's file is mostly what its last compaction cleared, read and dropped each time it's
 * opened (40 MB of a 30,000-item session). Used only if the file is the one it was read from (its inode) and still
 * has, just before `offset`, the bytes it had then: it's only ever appended to.
 */
interface Checkpoint {
    v: number;
    offset: number;
    ino: number;
    /** The TAIL_BYTES before `offset`, base64. */
    tail: string;
    state: SessionState;
}

/** What a checkpoint keeps of a session (Session.toState). */
interface SessionState {
    meta: SessionMeta;
    /** Its messages, or a digest of them in their place (Session.digest). */
    messages?: Message[];
    digest?: MessagesDigest;
    notices: TurnNotice[];
    backends: [string, BackendSession][];
    backendPlaces: [string, AccountPlace][];
    parked: ParkedBackend[];
    summary?: string;
    segments: number;
    lastCompactKept: boolean;
    model?: string;
    fastMode?: boolean;
    title?: string;
    workdir?: string;
    made?: { path: string; at: number }[];
    madeScanned?: boolean;
    goal?: GoalRecord;
    plans: PresentedPlan[];
    planLinks: PlanLink[];
    suggestions?: SuggestionRecord[];
    tagged?: string[];
    imported?: ImportRecord;
    cost: number;
    costUnknown: boolean;
    usageByModel: [string, { usage: Usage; cost: number; unknown?: boolean }][];
    backgroundTasks: [string, BackgroundTaskInfo][];
    heldReports?: [string, string][];
    /** As saved (JSON). */
    schedules: string;
    accounts: Record<string, string>;
    workedAt?: number;
}

const CHECKPOINT_VERSION = 5;
/** Lines that change its messages other than by adding one: read from a digest of them (Session.read), these can't be applied to it. */
const CHANGES_MESSAGES = new Set<string>(["compact", "rewind", "withdraw", "imagesRefused"]);
/**
 * `after`: read this far past a session's checkpoint (or with none), it's written anew. `most`: and kept only if it's
 * at most this much of what it's read in place of. (Tests set them low to checkpoint short sessions.)
 */
export const checkpointing = { after: 1024 * 1024, most: 0.5 };
const CHECKPOINT_TAIL = 256;

export function checkpointFile(file: string): string {
    return join(dirname(file), "state", basename(file).replace(/\.jsonl$/, ".json"));
}

/** The bytes of `file` (open as `fd`) before `offset`, as a checkpoint keeps them. */
function tailBefore(fd: number, offset: number): string {
    const n = Math.min(CHECKPOINT_TAIL, offset);
    const b = Buffer.alloc(n);
    readSync(fd, b, 0, n, offset - n);
    return b.toString("base64");
}

function readCheckpoint(file: string): Checkpoint | undefined {
    let cp: Checkpoint;
    try {
        cp = JSON.parse(readFileSync(checkpointFile(file), "utf-8")) as Checkpoint;
    } catch {
        return undefined;
    }
    if (cp?.v !== CHECKPOINT_VERSION || typeof cp.offset !== "number" || !cp.state?.meta) return undefined;
    let fd: number | undefined;
    try {
        fd = openSync(file, "r");
        const st = fstatSync(fd);
        if (st.ino !== cp.ino || st.size < cp.offset || tailBefore(fd, cp.offset) !== cp.tail) return undefined;
        return cp;
    } catch {
        return undefined;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

/** Whether it was written. */
function writeCheckpoint(file: string, offset: number, state: SessionState): boolean {
    let fd: number | undefined;
    try {
        fd = openSync(file, "r");
        const cp: Checkpoint = { v: CHECKPOINT_VERSION, offset, ino: fstatSync(fd).ino, tail: tailBefore(fd, offset), state };
        const json = JSON.stringify(cp);
        // Kept only if it's read in place of much more (a session never compacted keeps all its messages: no saving).
        if (json.length > offset * checkpointing.most) return false;
        const out = checkpointFile(file);
        ensureDir(dirname(out));
        const tmp = `${out}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
        writeFileSync(tmp, json, { mode: 0o600 });
        renameSync(tmp, out);
        return true;
    } catch {
        // Read whole next time, as without it.
        return false;
    } finally {
        if (fd !== undefined) closeSync(fd);
    }
}

/** How a message's line starts (write: redactedJson keeps the key order). */
const MSG_LINE = '{"t":"msg",';
/** What a compaction empties, or only changes what it empties: lines of these before the last one needn't be read. */
const CLEARED_BY_COMPACT = new Set<string>(["msg", "rewind", "withdraw", "notice", "imagesRefused"]);

/** A message's line, parsed when its message is first read (undefined: a torn line). */
function lazyMessage(raw: string): Line {
    let m: Message | undefined;
    let read = false;
    return {
        t: "msg",
        get m() {
            if (!read) {
                read = true;
                try {
                    const l = JSON.parse(raw) as Line;
                    if (l.t === "msg") m = l.m;
                } catch {
                    // a torn final line from a crash
                }
            }
            return m as Message;
        },
    } as Line;
}

function markRefused(m: Message, model: string) {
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

const str = (v: unknown): v is string => typeof v === "string" && v.length > 0;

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
function redactedData(d: NoticeData): NoticeData {
    const out: NoticeData = { ...d };
    const tasks = (l: StoppedTask[]) => l.map((t) => ({ label: redact(t.label), ...(t.command ? { command: redact(t.command) } : {}) }));
    if (d.title) out.title = redact(d.title);
    if (d.link) out.link = redact(d.link);
    if (d.account?.stopped) out.account = { ...d.account, stopped: tasks(d.account.stopped) };
    if (d.stopped) out.stopped = { ...d.stopped, tasks: tasks(d.stopped.tasks) };
    return out;
}

function stoppedTasks(l: unknown[]): StoppedTask[] {
    return l.filter((t): t is StoppedTask => Boolean(t) && str((t as StoppedTask).label)).map((t) => ({ label: t.label, ...(str(t.command) ? { command: t.command } : {}) }));
}

/** The last notice is a switch on `provider` with no message since (at `index`): the next switch there is one with it. */
function mergesWith(last: TurnNotice, provider: string, index: number): boolean {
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

// ---------------------------------------------------------------------------
// One writer per session. Each process keeps its own copy of the history and
// appends to the file, so two processes on one session (the GUI and a
// terminal) would interleave their turns, and the one opening it second would
// answer the other's running tool calls as interrupted. `<file>.lock` names
// the process that has it open; one that has exited doesn't count.

export class SessionInUseError extends Error {
    readonly code = "in_use";
    /** -1: a process that's claiming it right now. */
    constructor(
        readonly pid: number,
        lock: string,
    ) {
        // After a crash and a restart, an unrelated process can have the pid it names.
        super(`This session is open in another ${APP_TITLE} process${pid > 0 ? ` (pid ${pid})` : ""}, in the app or a terminal. Close it there first.${pid > 0 ? ` If none is running, delete ${lock}.` : ""}`);
    }
}

/** Files this process has claimed, with how many Session objects hold each (an unloading one can overlap the next). */
const held = new Map<string, number>();
let releaseOnExit = false;
const lockOf = (file: string) => `${file}.lock`;

function lockPid(file: string): number | undefined {
    return pidIn(lockOf(file));
}

function pidIn(lock: string): number | undefined {
    try {
        return pidOf(readFileSync(lock, "utf-8"));
    } catch {
        return undefined;
    }
}

function pidOf(body: string): number | undefined {
    try {
        const pid = Number((JSON.parse(body) as { pid?: unknown }).pid);
        return Number.isInteger(pid) && pid > 0 ? pid : undefined;
    } catch {
        return undefined;
    }
}

function running(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === "EPERM";
    }
}

/** The other running process that has this session open, if any. */
export function sessionHolder(file: string): number | undefined {
    return lockHolder(lockOf(file));
}

function lockHolder(lock: string): number | undefined {
    let body: string;
    try {
        body = readFileSync(lock, "utf-8");
    } catch {
        return undefined;
    }
    return holderIn(lock, body);
}

/** Who holds a lock that reads `body`: a running process, -1 for one still being written, or undefined when it's stale. */
function holderIn(lock: string, body: string): number | undefined {
    const pid = pidOf(body);
    if (pid !== undefined && pid !== process.pid && running(pid)) return pid;
    // Just created and not written yet (where there are no hard links, the other process is between two calls).
    if (pid === undefined) {
        try {
            if (Date.now() - statSync(lock).mtimeMs < 2000) return -1;
        } catch {
            // gone meanwhile
        }
    }
    return undefined;
}

/** Claim the session for this process, or throw SessionInUseError. Without a lock (a read-only folder) it carries on, as persistence does. */
export function hold(file: string) {
    const n = held.get(file);
    if (n) {
        held.set(file, n + 1);
        return;
    }
    const lock = lockOf(file);
    for (let attempt = 0; attempt < 3; attempt++) {
        let made: boolean;
        try {
            made = createLock(lock);
        } catch {
            return;
        }
        if (made) {
            held.set(file, 1);
            if (!releaseOnExit) {
                releaseOnExit = true;
                process.on("exit", () => {
                    for (const f of [...held.keys()]) unlock(f);
                    held.clear();
                });
            }
            return;
        }
        const pid = sessionHolder(file);
        if (pid) throw new SessionInUseError(pid, lock);
        // Can't be removed (a read-only folder): nothing can be written here either.
        if (!takeOver(lock)) return;
    }
    throw new SessionInUseError(-1, lock);
}

/**
 * Create the lock, already holding this process's pid (so no other process
 * sees it empty); false if there's one. Throws when there can't be one here.
 */
function createLock(lock: string): boolean {
    const body = JSON.stringify({ pid: process.pid, at: Date.now() });
    const tmp = `${lock}.${process.pid}.${randomBytes(4).toString("hex")}`;
    try {
        writeFileSync(tmp, body, { flag: "wx", mode: 0o600 });
    } catch {
        return createLockInPlace(lock, body);
    }
    try {
        linkSync(tmp, lock);
        return true;
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
        // No hard links on this file system.
        return createLockInPlace(lock, body);
    } finally {
        try {
            unlinkSync(tmp);
        } catch {
            // already gone
        }
    }
}

function createLockInPlace(lock: string, body: string): boolean {
    let fd: number;
    try {
        fd = openSync(lock, "wx", 0o600);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
        throw e;
    }
    try {
        writeSync(fd, body);
    } finally {
        closeSync(fd);
    }
    return true;
}

/**
 * Remove a lock left by a process that's gone. Two processes can find the
 * same stale lock, and by the time the second removes it the first may have
 * made its own: so it's removed only while holding `<lock>.takeover`, after
 * checking it again. True to try again (the next attempt sees who has it);
 * false if it can't be removed.
 */
export function takeOver(lock: string): boolean {
    const guard = `${lock}.takeover`;
    let fd: number;
    try {
        fd = openSync(guard, "wx", 0o600);
    } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") return false;
        // Another process is taking it over. One that crashed doing so left this behind.
        try {
            if (Date.now() - statSync(guard).mtimeMs > 10_000) unlinkSync(guard);
        } catch {
            // gone meanwhile
        }
        return true;
    }
    try {
        // Read once: a stale lock stays as read until it's removed here, but
        // one already gone can be made again at any moment (and mustn't be removed).
        const body = readFileSync(lock, "utf-8");
        if (holderIn(lock, body) === undefined) unlinkSync(lock);
        return true;
    } catch (e) {
        return (e as NodeJS.ErrnoException).code === "ENOENT";
    } finally {
        closeSync(fd);
        try {
            unlinkSync(guard);
        } catch {
            // already gone
        }
    }
}

/**
 * Claim a session's file without reading it (deleting one): throws
 * SessionInUseError while another process has it. Unlike opening one, it
 * doesn't carry on without the lock.
 */
export function holdSession(file: string) {
    hold(file);
    if (!held.has(file)) throw new Error(`Couldn't take ${lockOf(file)}, so the session was left alone.`);
}

export function releaseSession(file: string) {
    letGo(file);
}

export function letGo(file: string) {
    const n = held.get(file);
    if (!n) return;
    if (n > 1) {
        held.set(file, n - 1);
        return;
    }
    held.delete(file);
    unlock(file);
}

function unlock(file: string) {
    try {
        if (lockPid(file) === process.pid) unlinkSync(lockOf(file));
    } catch {
        // already gone
    }
}

/**
 * A crash can leave an assistant tool call without results. Providers reject
 * that, so answer dangling calls with an "interrupted" result on load.
 */
function repairTail(s: Session) {
    const last = s.lastMessage;
    if (!last || last.role !== "assistant") return;
    const calls = last.content.filter((p) => p.type === "tool_call");
    if (!calls.length) return;
    s.push({
        role: "user",
        content: calls.map((c) => ({ type: "tool_result" as const, toolCallId: (c as { id: string }).id, toolName: (c as { name: string }).name, content: "Interrupted: the session ended before this tool ran.", isError: true })),
        meta: { kind: "tool_results" },
    });
}

/** While a session works, how often at most a worked line goes down (Session.worked). */
const WORKED_EVERY_MS = 60_000;
/** While saving fails (a full disk), how often what waits is tried again (a test sets it lower). */
export const savingRetry = { ms: 5_000 };
const CHUNK_BYTES = 256 * 1024;
const MAX_LINE_BYTES = 64 * 1024 * 1024;
/** Enough of a line to see its record type, and a message's role. */
const PREFIX_BYTES = 32;
const MSG_PREFIX = '{"t":"msg"';
/** A message's role, from its line's start ("u" or "a"). */
const ROLE_AT = '{"t":"msg","m":{"role":"'.length;
/** How much of a message line's end is kept: enough for the markers a stop writes (INTERRUPT_ENDS). */
const LINE_END_BYTES = 128;
/** How a message a stop writes ends its line: the marker alone, or after the tools' results. */
const INTERRUPT_ENDS = [/"text":"\[Request interrupted by user\]"\}\],"meta":\{"kind":"interrupt"\}\}\}$/, /"text":"\[Request interrupted by user for tool use\]"\}\],"meta":\{"kind":"tool_results"\}\}\}$/];
const TOOL_CALL = Buffer.from('"type":"tool_call"');

/** A note Cavvy adds as a turn ends, after the reply (stopped background tasks, messages to send again): its line's end. */
const ENDED_NOTE_END = /,"ended":true\}\}\}$/;

/** How a message leaves its turn (SessionHead.last); `before`, the one before's. */
function lastOf(m: Message, before?: SessionHead["last"]): SessionHead["last"] {
    // Written after the reply, as the turn ends: the turn is as the reply left it. (A reminder that continues the
    // turn, a hook's "keep going" or a wake, leaves it open.) So is a CLI's own turn this session's model couldn't take over.
    if (m.role === "user" && m.meta?.ended) return before;
    if (m.role === "assistant") return m.content.some((p) => p.type === "tool_call") ? "open" : "done";
    if (m.meta?.kind === "interrupt" || m.content.some((p) => p.type === "text" && p.text.startsWith("[Request interrupted by user"))) return "stopped";
    return "open";
}

interface SessionHead {
    cwd?: string;
    from?: string;
    title?: string;
    /** The model it last used ("provider:id"). */
    model?: string;
    first?: string;
    /** The index of the message `first` came from; -1 once a compaction keeps it as the title. */
    firstAt?: number;
    /** Messages after rewinds and compactions, as load() would have them. */
    count: number;
    /** When it last worked (worked lines). */
    workedAt?: number;
    /**
     * How its last message leaves its last turn: "done" (a reply), "stopped" (the marker a stop writes), "open" (a
     * prompt or tool calls with nothing after: the turn was cut off, unless it's working now). Unknown after a rewind.
     */
    last?: "done" | "stopped" | "open";
    /** `last` was looked for (heads kept before it was, cache/session-heads.json, have it found from the file's end). */
    lastRead?: true;
}

/**
 * The session's cwd, title, first prompt and message count, without loading
 * it (sessions can be large). Every line is scanned, so later renames,
 * rewinds and compactions count, but only those records, the meta line and
 * messages up to the first prompt are parsed; other messages are only counted.
 */
/** What sessionHead found, by file: kept while the file is the same one, and taken on from where it left off when it's grown. */
const heads = new Map<string, { ino: number; size: number; mtimeMs: number; scanned: number; tail: Buffer; head: SessionHead }>();
const TAIL_BYTES = 64;
/**
 * A first prompt as a head keeps it: a title comes from its start, so a long one is kept as that much, here and on
 * disk (a reminder block first, which a title leaves out, taken out before it's cut). A thousand pasted logs aren't
 * each kept whole for as long as the server runs.
 */
const FIRST_CHARS = 2000;
function shortFirst(t: string | undefined): string | undefined {
    if (!t || t.length <= FIRST_CHARS) return t;
    // Nothing but a reminder: its start, as before, not nothing (a head with no first prompt looks on for one).
    // A copy: a slice would keep the whole prompt.
    return ownCopy(t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trimStart().slice(0, FIRST_CHARS) || t.slice(0, FIRST_CHARS));
}
/**
 * The same, on disk (cache/session-heads.json): a list of a thousand sessions after a restart reads one file and stats
 * each session's, rather than reading every one. Read once; written when it changed, after a list (saveSessionHeads).
 */
const headsFile = () => join(paths.home(), "cache", "session-heads.json");
let headsLoaded = false;
let headsDirty = false;

function loadHeads() {
    if (headsLoaded) return;
    headsLoaded = true;
    try {
        const saved = JSON.parse(readFileSync(headsFile(), "utf-8")) as { version?: number; heads?: Record<string, { ino: number; size: number; mtimeMs: number; scanned: number; tail: string; head: SessionHead }> };
        if (saved.version !== 1 || !saved.heads) return;
        for (const [file, h] of Object.entries(saved.heads)) {
            if (heads.size >= 4096) break;
            if (typeof h?.size !== "number" || typeof h.scanned !== "number" || typeof h.head?.count !== "number") continue;
            if (!heads.has(file)) heads.set(file, { ...h, tail: Buffer.from(String(h.tail), "base64") });
        }
    } catch {
        // None yet, or unreadable: each session's file is read, as without it.
    }
}

/** sessionHead's findings, written if they changed (a cache: not synced, and lost harmlessly). */
export function saveSessionHeads() {
    if (!headsDirty) return;
    headsDirty = false;
    try {
        const out: Record<string, unknown> = {};
        for (const [file, h] of heads) out[file] = { ...h, tail: h.tail.toString("base64"), head: { ...h.head, first: shortFirst(h.head.first) } };
        const file = headsFile();
        ensureDir(join(paths.home(), "cache"));
        const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}`;
        writeFileSync(tmp, JSON.stringify({ version: 1, heads: out }), { mode: 0o600 });
        renameSync(tmp, file);
    } catch {
        // Next time.
    }
}

function sessionHead(file: string): SessionHead {
    loadHeads();
    const fd = openSync(file, "r");
    try {
        const st = fstatSync(fd);
        const had = heads.get(file);
        if (had && had.ino === st.ino && had.size === st.size && had.mtimeMs === st.mtimeMs) {
            if (!had.head.lastRead) {
                had.head = { ...had.head, last: lastFromEnd(fd, had.scanned), lastRead: true };
                headsDirty = true;
            }
            return { ...had.head };
        }
        // Sessions are appended to: one that's only grown since is read from the end of its last whole line. One
        // replaced, cut or rewritten (the bytes before that point aren't the same) is read again from the start.
        let from = 0;
        let head: SessionHead = { count: 0 };
        if (had && had.ino === st.ino && st.size >= had.scanned) {
            const tail = Buffer.alloc(had.tail.length);
            if (readSync(fd, tail, 0, tail.length, had.scanned - tail.length) === tail.length && tail.equals(had.tail)) {
                from = had.scanned;
                head = { ...had.head };
            }
        }
        const scanned = scanHead(fd, from, head);
        // Taken on from a head kept before `last` was, with no message since: found from the file's end.
        if (!head.lastRead) {
            if (from > 0 && head.last === undefined) head.last = lastFromEnd(fd, scanned);
            head.lastRead = true;
        }
        const tail = Buffer.alloc(Math.min(TAIL_BYTES, scanned));
        readSync(fd, tail, 0, tail.length, scanned - tail.length);
        if (heads.size >= 4096 && !heads.has(file)) heads.delete(heads.keys().next().value!);
        heads.set(file, { ino: st.ino, size: st.size, mtimeMs: st.mtimeMs, scanned, tail, head: { ...head } });
        headsDirty = true;
        return head;
    } finally {
        closeSync(fd);
    }
}

/** sessionHead's scan from `from` (the start of a line) into `head`: where its last whole line ends. */
function scanHead(fd: number, from: number, head: SessionHead): number {
    let scanned = from;
    const chunk = Buffer.alloc(CHUNK_BYTES);
    let parts: Buffer[] = [];
    let len = 0;
    // The line's last bytes: a whole message record ends with "}}", and a stop's marker is seen there (SessionHead.last).
    let end = "";
    // Whether the current line is parsed; undefined until its record type is visible.
    let wanted: boolean | undefined;
    // A message line not parsed: its role, and (a reply's) whether it calls tools, looked for as it streams past.
    let role = "";
    let calls = false;
    let carry = Buffer.alloc(0);
    const look = (b: Buffer) => {
        if (calls || role !== "a") return;
        const at = carry.length ? Buffer.concat([carry, b]) : b;
        calls = at.includes(TOOL_CALL);
        carry = Buffer.from(at.subarray(Math.max(0, at.length - TOOL_CALL.length + 1)));
    };
    const decide = () => {
        const whole = Buffer.concat(parts);
        const prefix = whole.subarray(0, PREFIX_BYTES).toString("latin1");
        wanted = prefix.startsWith(MSG_PREFIX) ? !head.first : !/^\{"t":"(usage|backend|notice|import|subagent|plan|planLink|suggestion)"/.test(prefix);
        if (!wanted && prefix.startsWith(MSG_PREFIX)) {
            role = prefix[ROLE_AT] ?? "";
            look(whole);
        }
        if (!wanted) parts = [Buffer.from(prefix, "latin1")];
    };
    for (let pos = from, n: number; (n = readSync(fd, chunk, 0, chunk.length, pos)) > 0; pos += n) {
        const c = chunk.subarray(0, n);
        for (let start = 0; start < n; ) {
            const nl = c.indexOf(10, start);
            const piece = c.subarray(start, nl < 0 ? n : nl);
            end = (end + piece.subarray(Math.max(0, piece.length - LINE_END_BYTES)).toString("latin1")).slice(-LINE_END_BYTES);
            if (wanted === false) look(piece);
            if (wanted !== false) {
                parts.push(Buffer.from(piece)); // chunk is reused
                len += piece.length;
            }
            if (wanted === undefined && len >= PREFIX_BYTES) decide();
            // Too big to parse: still counted if it's a message.
            if (wanted && len > MAX_LINE_BYTES) {
                parts = [Buffer.concat(parts).subarray(0, PREFIX_BYTES)];
                wanted = false;
            }
            if (nl < 0) break;
            if (wanted === undefined) decide();
            if (wanted) readHeadLine(Buffer.concat(parts).toString("utf-8"), head);
            // A torn line, which load() skipped (and ended), isn't counted.
            else if (end.endsWith("}}") && Buffer.concat(parts).toString("latin1").startsWith(MSG_PREFIX)) {
                head.count++;
                head.last = role === "a" ? (calls ? "open" : "done") : ENDED_NOTE_END.test(end) ? head.last : INTERRUPT_ENDS.some((r) => r.test(end)) ? "stopped" : "open";
            }
            parts = [];
            len = 0;
            end = "";
            wanted = undefined;
            role = "";
            calls = false;
            carry = Buffer.alloc(0);
            start = nl + 1;
            scanned = pos + start;
        }
    }
    // A torn last line (no newline yet) is ignored, as load() does: read again once it's whole.
    return scanned;
}

/** How far back from a file's end its last message is looked for when a kept head doesn't say (SessionHead.lastRead). */
const LAST_FROM_END_BYTES = 256 * 1024;

/** SessionHead.last, from the whole lines in the file's last LAST_FROM_END_BYTES before `end`: undefined if none says. */
function lastFromEnd(fd: number, end: number): SessionHead["last"] {
    const from = Math.max(0, end - LAST_FROM_END_BYTES);
    const buf = Buffer.alloc(end - from);
    const n = readSync(fd, buf, 0, buf.length, from);
    const lines = buf.subarray(0, n).toString("utf-8").split("\n");
    // The first piece may be the end of a line that started before.
    if (from > 0) lines.shift();
    let last: SessionHead["last"];
    for (const raw of lines) {
        if (raw.startsWith(MSG_PREFIX)) {
            try {
                last = lastOf((JSON.parse(raw) as { m: Message }).m, last);
            } catch {
                // torn: as load() does, skipped
            }
        } else if (/^\{"t":"(rewind|withdraw|compact)"/.test(raw)) last = undefined;
    }
    return last;
}

function readHeadLine(raw: string, head: SessionHead) {
    if (!raw.trim()) return;
    let l: Line;
    try {
        l = JSON.parse(raw) as Line;
    } catch {
        return;
    }
    if (l.t === "meta") {
        head.cwd = l.cwd;
        if (typeof l.from === "string") head.from = l.from;
    }
    else if (l.t === "title") head.title = l.title;
    else if (l.t === "model") head.model = l.model;
    else if (l.t === "worked" && typeof l.at === "number" && Number.isFinite(l.at)) head.workedAt = Math.max(head.workedAt ?? -Infinity, l.at);
    else if (l.t === "msg") {
        if (!head.first && l.m.role === "user" && (l.m.meta?.kind ?? "prompt") === "prompt") {
            head.first = shortFirst(l.m.meta?.display ?? textOf(l.m));
            head.firstAt = head.count;
        }
        head.count++;
        head.last = lastOf(l.m, head.last);
    } else if (l.t === "rewind") {
        // Its last message is now an earlier one, not seen here.
        if (l.count < head.count) head.last = undefined;
        head.count = Math.min(head.count, l.count);
        if (head.firstAt !== undefined && head.firstAt >= l.count) head.first = head.firstAt = undefined;
    } else if (l.t === "withdraw" && l.index < head.count) {
        if (l.index === head.count - 1) head.last = undefined;
        head.count--;
        if (head.firstAt === l.index) head.first = head.firstAt = undefined;
        else if (head.firstAt !== undefined && head.firstAt > l.index) head.firstAt--;
    } else if (l.t === "compact") {
        head.count = 0;
        head.last = undefined;
        // The conversation's opening prompt still names it after a compaction.
        if (head.first !== undefined) head.firstAt = -1;
    }
}

export interface CliLink {
    provider: string;
    id: string;
    /** Imported from it, ran on it, or one of its sub-agents ran on it. */
    kind: "import" | "backend" | "subagent";
}

/**
 * The Claude Code and Codex sessions a session file is tied to: the one it was
 * imported from, every backend session it ran on (an id can change when a
 * resume fails), and the ones its sub-agents ran on. Only those records are parsed; other lines are skipped as
 * they stream past.
 */
export function cliLinks(file: string): CliLink[] {
    const out: CliLink[] = [];
    const fd = openSync(file, "r");
    try {
        const chunk = Buffer.alloc(CHUNK_BYTES);
        let parts: Buffer[] = [];
        let len = 0;
        let wanted: boolean | undefined;
        for (let pos = 0, n: number; (n = readSync(fd, chunk, 0, chunk.length, pos)) > 0; pos += n) {
            const c = chunk.subarray(0, n);
            for (let start = 0; start < n; ) {
                const nl = c.indexOf(10, start);
                const piece = c.subarray(start, nl < 0 ? n : nl);
                if (wanted !== false) {
                    parts.push(Buffer.from(piece));
                    len += piece.length;
                    if (len >= PREFIX_BYTES || nl >= 0) {
                        const prefix = Buffer.concat(parts).subarray(0, PREFIX_BYTES).toString("latin1");
                        wanted = /^\{"t":"(import|backend|subagent)"/.test(prefix) && len < 64 * 1024;
                        if (!wanted) parts = [];
                    }
                }
                if (nl < 0) break;
                if (wanted) {
                    try {
                        const l = JSON.parse(Buffer.concat(parts).toString("utf-8")) as Line;
                        if (l.t === "import" && !l.inherited && typeof l.source === "string" && typeof l.id === "string") out.push({ provider: l.source, id: l.id, kind: "import" });
                        else if (l.t === "backend" && !l.fork && typeof l.provider === "string" && typeof l.id === "string" && l.id) out.push({ provider: l.provider, id: l.id, kind: "backend" });
                        else if (l.t === "subagent" && typeof l.provider === "string" && typeof l.id === "string" && l.id) out.push({ provider: l.provider, id: l.id, kind: "subagent" });
                    } catch {
                        // torn line
                    }
                }
                parts = [];
                len = 0;
                wanted = undefined;
                start = nl + 1;
            }
        }
    } finally {
        closeSync(fd);
    }
    return out;
}

/** Different paths can share a sessions folder (foo-bar and foo.bar); the session records its own. */
function sameProject(head: SessionHead, cwd: string): boolean {
    return head.cwd === undefined || resolve(head.cwd) === resolve(cwd);
}

export function listSessions(cwd: string, limit = 50): SessionSummary[] {
    const dir = projectStateDir(cwd);
    if (!existsSync(dir)) return [];
    const files: { f: string; file: string; mtimeMs: number; createdAt: number }[] = [];
    for (const f of readdirSync(dir)) {
        if (!f.endsWith(".jsonl")) continue;
        const file = join(dir, f);
        try {
            const st = statSync(file);
            files.push({ f, file, mtimeMs: st.mtimeMs, createdAt: st.birthtimeMs || st.ctimeMs });
        } catch {
            // vanished or unreadable
        }
    }
    const out = newestByWork(files, limit, ({ f, file, mtimeMs, createdAt }) => {
        const head = sessionHead(file);
        if (!head.count || !sameProject(head, cwd)) return;
        return {
            id: f.replace(/\.jsonl$/, ""),
            file,
            cwd,
            createdAt,
            updatedAt: workTime(head, mtimeMs),
            title: (head.title ?? head.first ?? "(untitled)").replace(/\s+/g, " ").trim().slice(0, 120),
            messages: head.count,
            model: head.model,
            ...(head.last === "stopped" || head.last === "open" ? { stopped: true as const } : {}),
        };
    });
    out.sort((a, b) => b.updatedAt - a.updatedAt);
    saveSessionHeads();
    return out.slice(0, limit);
}

/** A session file's title (its first prompt if it has none), folder and project (SessionMeta.from), without loading it: a trashed one's, say. */
export function sessionLabel(file: string): { title: string; cwd?: string; from?: string } {
    const head = sessionHead(file);
    return { title: (head.title ?? head.first ?? "(untitled)").replace(/\s+/g, " ").trim().slice(0, 120), cwd: head.cwd, from: head.from };
}

/** The folder a session file records, without loading it. */
export function sessionFolder(file: string): string | undefined {
    try {
        return sessionHead(file).cwd;
    } catch {
        return undefined;
    }
}

/** The folders of sessions another running process has open: all of them, however old (a session takes its lock with its first message). */
export function heldSessionFolders(): string[] {
    const root = paths.projectsDir();
    const out: string[] = [];
    let dirs: string[] = [];
    try {
        dirs = readdirSync(root);
    } catch {
        return out;
    }
    for (const d of dirs) {
        let names: string[];
        try {
            names = readdirSync(join(root, d));
        } catch {
            continue;
        }
        for (const f of names) {
            if (!f.endsWith(".jsonl.lock")) continue;
            const file = join(root, d, f.slice(0, -".lock".length));
            if (sessionHolder(file) === undefined) continue;
            try {
                const cwd = sessionHead(file).cwd;
                if (cwd) out.push(cwd);
            } catch {
                // vanished or unreadable
            }
        }
    }
    return out;
}

/**
 * Sessions from every project, newest first (the GUI's sidebar). Each
 * session records its own folder, so the lossy folder names under
 * ~/.cavvy/projects/ don't matter. Only the newest `limit` files are read.
 */
/**
 * `match`: only sessions it accepts are listed, and their files are read newest first until `limit` match (or
 * `maxRead` files are read): a search reads no more than it needs.
 */
export function listAllSessions(limit = 200, o: { match?: (s: SessionSummary) => boolean; maxRead?: number; capped?: () => void } = {}): SessionSummary[] {
    const root = paths.projectsDir();
    if (!existsSync(root)) return [];
    const files = sessionFiles(root);
    if (!files) return [];
    const out = newestByWork(files.slice(), limit, ({ f, file, mtimeMs, createdAt }) => {
        const head = sessionHead(file);
        if (!head.count || !head.cwd) return;
        const s: SessionSummary = {
            id: f.replace(/\.jsonl$/, ""),
            file,
            cwd: head.cwd,
            createdAt,
            updatedAt: workTime(head, mtimeMs),
            title: (head.title ?? head.first ?? "(untitled)").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/\s+/g, " ").trim().slice(0, 120),
            messages: head.count,
            model: head.model,
            ...(head.last === "stopped" || head.last === "open" ? { stopped: true as const } : {}),
            ...(head.from ? { from: head.from } : {}),
        };
        return !o.match || o.match(s) ? s : undefined;
    }, o.maxRead, o.capped);
    saveSessionHeads();
    return out;
}

type ListedFile = { f: string; file: string; mtimeMs: number; size: number; createdAt: number };
/** Every session file as last listed whole, newest first, with each project folder's mtime then and when. */
let listedFiles: { root: string; files: ListedFile[]; folders: Map<string, number>; at: number; writes: number } | undefined;
/**
 * Listed whole more than this long ago, it's listed whole again after the call, for the next. Until then, only the
 * newest RELISTED_RECENT files are looked at again (what's being written to is among them; a file put in or taken out
 * changes its folder's mtime). Statted whole at each call, 10,000 sessions held the server 22-34 ms each time a window
 * opened or the sidebar was listed (measured): as long as history grows.
 */
const RELIST_MS = 1000;
const RELISTED_RECENT = 64;

let relistTimer: ReturnType<typeof setTimeout> | undefined;

const folderTime = (dir: string) => {
    try {
        return statSync(dir).mtimeMs;
    } catch {
        return -1;
    }
};

/** The session files under `root`, newest first (undefined: it couldn't be read). */
function sessionFiles(root: string): ListedFile[] | undefined {
    let dirs: string[];
    try {
        dirs = readdirSync(root);
    } catch {
        return undefined;
    }
    const was = listedFiles;
    if (was && was.root === root && dirs.length === was.folders.size && dirs.every((d) => was.folders.get(d) === folderTime(join(root, d)))) {
        if (performance.now() - was.at >= RELIST_MS && !relistTimer) {
            relistStarted = performance.now();
            relistTimer = setTimeout(() => {
                void listWholeLater(root).finally(() => (relistTimer = undefined));
            }, 0);
            relistTimer.unref?.();
        }
        let changed = false;
        // Those this process wrote to since too, wherever they were (one far down, reopened and written to, is the
        // newest now). Another process's write is seen by the next whole listing, at most RELIST_MS on.
        const writes = sessionWriteCount();
        const written = writtenAfter(was.writes);
        was.writes = writes;
        const files = was.files.map((x, i): ListedFile | undefined => {
            if (i >= RELISTED_RECENT && !written?.has(x.file)) return x;
            try {
                const st = statSync(x.file);
                if (st.mtimeMs === x.mtimeMs && st.size === x.size) return x;
                changed = true;
                return st.isFile() ? { ...x, mtimeMs: st.mtimeMs, size: st.size } : undefined;
            } catch {
                changed = true;
                return undefined;
            }
        });
        if (changed) listedFiles = { ...was, files: files.filter((x): x is ListedFile => x !== undefined).sort((a, b) => b.mtimeMs - a.mtimeMs) };
        return listedFiles!.files;
    }
    return listWhole(root, dirs);
}

/** As listWhole, letting the server's other work run every RELIST_SLICE files (what's listed is the same). */
const RELIST_SLICE = 500;
async function listWholeLater(root: string): Promise<void> {
    const writes = sessionWriteCount();
    let dirs: string[];
    try {
        dirs = readdirSync(root);
    } catch {
        return;
    }
    const files: ListedFile[] = [];
    const folders = new Map<string, number>();
    let since = 0;
    for (const d of dirs) {
        const dir = join(root, d);
        folders.set(d, folderTime(dir));
        let names: string[];
        try {
            names = readdirSync(dir);
        } catch {
            continue;
        }
        for (const f of names) {
            if (!f.endsWith(".jsonl")) continue;
            if (++since >= RELIST_SLICE) {
                since = 0;
                await new Promise((r) => setImmediate(r));
            }
            const file = join(dir, f);
            try {
                const st = statSync(file);
                if (st.isFile()) files.push({ f, file, mtimeMs: st.mtimeMs, size: st.size, createdAt: st.birthtimeMs || st.ctimeMs });
            } catch {
                // vanished or unreadable
            }
        }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    // Listed whole meanwhile (a folder changed, say): that's the newer.
    if (listedFiles && listedFiles.root === root && listedFiles.at > relistStarted) return;
    listedFiles = { root, files, folders, at: performance.now(), writes };
}
let relistStarted = 0;

function listWhole(root: string, dirs: string[]): ListedFile[] {
    const writes = sessionWriteCount();
    const files: ListedFile[] = [];
    const folders = new Map<string, number>();
    for (const d of dirs) {
        const dir = join(root, d);
        folders.set(d, folderTime(dir));
        let names: string[];
        try {
            names = readdirSync(dir);
        } catch {
            continue;
        }
        for (const f of names) {
            if (!f.endsWith(".jsonl")) continue;
            const file = join(dir, f);
            try {
                const st = statSync(file);
                if (st.isFile()) files.push({ f, file, mtimeMs: st.mtimeMs, size: st.size, createdAt: st.birthtimeMs || st.ctimeMs });
            } catch {
                // vanished or unreadable
            }
        }
    }
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    listedFiles = { root, files, folders, at: performance.now(), writes };
    return files;
}

/** When it last worked: never after its file was last written (a clock set back since), so newestByWork can stop early. */
function workTime(head: SessionHead, mtimeMs: number): number {
    return Math.min(head.workedAt ?? mtimeMs, mtimeMs);
}

/**
 * The `limit` sessions that worked last, newest first. A file is never older than its last worked line, so files are
 * read newest first, and only until the rest can't be among them: as few as are listed when nothing but work wrote.
 */
function newestByWork<F extends { mtimeMs: number }>(files: F[], limit: number, summary: (f: F) => SessionSummary | undefined, maxRead = Infinity, capped?: () => void): SessionSummary[] {
    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    const out: SessionSummary[] = [];
    const byWork = (a: SessionSummary, b: SessionSummary) => b.updatedAt - a.updatedAt;
    let read = 0;
    for (const f of files) {
        // A filtered listing that finds few: it stops after reading so many, newest first.
        if (++read > maxRead) {
            if (out.length < limit) capped?.();
            break;
        }
        if (out.length >= limit) {
            out.sort(byWork).length = limit;
            if (limit === 0 || f.mtimeMs < out[limit - 1]!.updatedAt) break;
        }
        try {
            const s = summary(f);
            if (s) out.push(s);
        } catch {
            // skip unreadable files
        }
    }
    return out.sort(byWork).slice(0, limit);
}

/** A session file by id, in any project (ids are unique: timestamp and random suffix). */
export function findSessionAnywhere(id: string): string | undefined {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return undefined;
    const root = paths.projectsDir();
    let dirs: string[] = [];
    try {
        dirs = readdirSync(root);
    } catch {
        return undefined;
    }
    for (const d of dirs) {
        const file = join(root, d, `${id}.jsonl`);
        if (existsSync(file)) return file;
    }
    return undefined;
}

export function findSession(cwd: string, idOrPrefix: string): string | undefined {
    if (/^[A-Za-z0-9_-]+$/.test(idOrPrefix)) {
        const exact = join(projectStateDir(cwd), `${idOrPrefix}.jsonl`);
        try {
            const head = existsSync(exact) ? sessionHead(exact) : undefined;
            if (head?.count && sameProject(head, cwd)) return exact;
        } catch {
            // fall back to the listing
        }
    }
    const all = listSessions(cwd, 1000);
    return all.find((s) => s.id === idOrPrefix)?.file ?? all.find((s) => s.id.startsWith(idOrPrefix))?.file;
}

// ---------------------------------------------------------------------------
// Prompt history (up-arrow), shared across sessions per project.

export function loadPromptHistory(cwd: string, limit = 500): string[] {
    const file = paths.history();
    if (!existsSync(file)) return [];
    try {
        const out: string[] = [];
        // From its end, as far back as it takes: it's every project's, kept for good.
        linesFromEnd(file, (raw) => {
            if (!raw) return;
            try {
                const e = JSON.parse(raw) as { cwd: string; text: string };
                if (e.cwd === cwd && e.text && out[out.length - 1] !== e.text) out.push(e.text);
            } catch {
                // ignore
            }
            return out.length < limit;
        });
        return out.reverse();
    } catch {
        return [];
    }
}

export function appendPromptHistory(cwd: string, text: string) {
    try {
        ensureDir(paths.home());
        const file = paths.history();
        const existed = existsSync(file);
        appendFileSync(file, redactedJson({ cwd, text, ts: Date.now() }) + "\n", { mode: 0o600 });
        if (!existed) chmodSync(file, 0o600);
    } catch {
        // ignore
    }
}
