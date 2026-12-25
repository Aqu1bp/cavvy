// Sessions are append-only JSONL files under ~/.cavvy/projects/<slug>/.
// Each line is one record; a "compact" record starts a fresh history and a
// "rewind" record cuts it back (/rewind).
// Everything is passed through the redactor before it touches disk.

import { appendFileSync, existsSync, rmSync, statSync, chmodSync } from "fs";
import { join } from "path";
import { randomBytes } from "crypto";
import { readCheckpoint, CHANGES_MESSAGES, checkpointing, writeCheckpoint, type SessionState } from "./session-checkpoint";
import { reportKey, redactMessage, redactedData, addNotice, mergesWith, PLAN_MAX_CHARS, PLANS_KEPT, keepSuggestion, noticesUpTo, markRefused, CLEARED_BY_COMPACT, turnNotice, validGoal, validLink, validUsage, validTask, readLines, type SessionMeta, type PresentedPlan, type TurnNotice, type ImportRecord, type Line } from "./session-lines";
import { letGo, hold } from "./session-lock";
import { canShare, placeFields, findsIn, samePlace, type BackendSession, type ParkedBackend } from "./session-threads";
import { ensureDir, projectStateDir, APP_VERSION } from "../config/paths";
import type { Message, Usage } from "../providers/types";
import type { NoticeAccount, NoticeData, NoticeStopped, PlanLink } from "../server/protocol";
import { accountNoticeText, stoppedText } from "../providers/account-notice";
import { rewoundAway, validRecord, type SuggestionRecord } from "./suggestions";
import type { GoalRecord } from "./goal";
import { noteSessionWrite } from "./session-writes";
import type { BackgroundTaskInfo } from "../backends/live/info";
import { redact, redactedJson } from "../util/redact";
import { digestOf, digestWith, isPromptMessage, type MessagesDigest } from "./history-digest";
import { accountPlace, defaultAccount, validAccountId, type AccountPlace } from "../providers/accounts";
import { validJob, type ScheduledJob } from "./schedule";
import { baseCli, sameCli } from "../backends/defs";

export { redactedJson };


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
    private hookContext: string[] = [];

    addHookContext(text: string) {
        this.hookContext.push(text);
    }

    takeHookContext(): string[] {
        return this.hookContext.splice(0);
    }

    /** Files SessionStart hooks asked FileChanged to watch (never saved). */
    hookWatchPaths?: string[];
    /** SessionStart hooks still running: a turn waits for them, for their context and watch paths. */
    get hooksStarting(): Promise<void> | undefined {
        return this.starting;
    }
    private starting?: Promise<void>;

    /** Hooks its next turn waits for, besides those it waits for already (the plugins', once the model is known). */
    waitsForHooks(started: Promise<unknown>) {
        this.starting = Promise.all([this.starting, started.catch(() => undefined)]).then(() => {});
    }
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

    /** The file, with its first line. None is left by a failed try: half a first line would be taken for a whole one by the next. */
    private begin() {
        if (existsSync(this.file)) return;
        try {
            appendFileSync(this.file, redactedJson({ t: "meta", ...this.meta }) + "\n", { mode: 0o600 });
        } catch (error) {
            rmSync(this.file, { force: true });
            throw error;
        }
        // Made so already (mode, above). A drive without permissions can refuse this, and it's saved all the same.
        try {
            chmodSync(this.file, 0o600);
        } catch {}
    }

    /** Whether it's on disk now. Without a line: what waits (saving failed) is written, if it can be now. */
    private write(line?: Line): boolean {
        if (!this.persist || this.released) return false;
        if (!line && !this.pending.length) return true;
        if (!this.started && !this.failing && line?.t !== "msg" && !existsSync(this.file)) {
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
                this.begin();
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
        // Its named instances' threads live in the account's home too.
        for (const p of this.threadsOf(provider)) {
            if (this.backends.has(p) && !this.continuesIn(p, place, id)) this.parkBackend(p);
            this.unpark(p, place);
        }
        this.accounts[provider] = id;
        this.write({ t: "account", provider, id });
        return true;
    }

    /** The providers with a thread here, running or parked, that run `cli`: itself and its named instances. */
    private threadsOf(cli: string): string[] {
        return [...new Set([...this.backends.keys(), ...this.parked.map((p) => p.provider)])].filter((p) => sameCli(p, cli));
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
                this.begin();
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

    /** What it is, as read from its file (Session.read): its checkpoint's state (readCheckpoint). `digested`: with a digest of its messages in their place (digestOf), not them. */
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
        const read = readLines(file, cp, upTo);
        const { lines, end } = read;
        if (!read.meta) throw new Error(`Not a session file: ${file}`);
        // Read from a digest of its messages, and some changed since other than by adding one: all of it, as without one.
        if (cp?.state.digest && lines.some((l) => CHANGES_MESSAGES.has(l.t))) return Session.read(file, persist, true, repair, upTo);
        const s = new Session(read.meta, { file, persist });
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
        s.restoreWorkedAt(lines, cp?.state.workedAt, writtenAt);
        if (persist && !read.empty && !read.endsWithNewline) s.endTornLine(file, writtenAt);
        // Each message's line length: what a checkpoint would hold of it, about.
        const kept = new WeakMap<Message, number>();
        // Before the last compaction: nothing it clears (the messages and all that's about them) is read.
        const lastCompact = lines.findLastIndex((l) => l.t === "compact");
        for (let i = 0; i < lines.length; i++) {
            const l = lines[i]!;
            if (i < lastCompact && CLEARED_BY_COMPACT.has(l.t)) continue;
            if (l.t === "msg") s.takeMessage(l, read.sizes.get(l) ?? 0, kept);
            else s.take(l);
        }
        // Read far past where it was read from before (or all of it): from here, next time. As it is now, read: what
        // happens to it from here (a repair below) is written to it, and read from it next time.
        // Not where its messages alone are more than it would be kept at: a session never compacted (a Claude Code one's)
        // has all of them, and making that checkpoint to throw it away was 18 ms of opening one of 100,000 items.
        // Where they are most of it, a digest of them in their place (toState): opened from it, they're read only when
        // they're asked for.
        const bytesPerChar = read.chars ? (end - (cp?.offset ?? 0)) / read.chars : 1;
        if (!s.digest && s.loadedMessages.reduce((n, m) => n + (kept.get(m) ?? 0), 0) * bytesPerChar * 0.9 > end * checkpointing.most) s.digestible = true;
        if (persist && read.endsWithNewline && end - (cp?.offset ?? 0) >= checkpointing.after) writeCheckpoint(file, end, s.toState(s.digestible));
        // A switch away torn between parking the thread and letting it go (parkBackend): it's the session's, once. Its
        // parked line is dropped in the file too (not when read only), or a forget or a rewind that ends the session's
        // copy, with nothing written about the thread in between, would leave that line to bring the thread back.
        for (const p of s.parked.filter((p) => s.backends.get(p.provider)?.id === p.session.id)) s.dropParked(p);
        if (repair) repairTail(s);
        return s;
    }

    /** When it last did work: its lines', its checkpoint's, and never after the file was last written. */
    private restoreWorkedAt(lines: readonly Line[], before: number | undefined, writtenAt: number) {
        for (const l of lines) if (l.t === "worked" && typeof l.at === "number" && Number.isFinite(l.at)) this.workedAt = Math.max(this.workedAt ?? -Infinity, l.at);
        // (And as of its checkpoint.)
        if (before !== undefined) this.workedAt = Math.max(this.workedAt ?? -Infinity, before);
        // Never after the file was last written (a clock set back since): the listing counts on it (newestByWork).
        if (this.workedAt !== undefined) this.workedAt = Math.min(this.workedAt, writtenAt);
        this.savedWorkedAt = this.workedAt;
        this.writtenAt = writtenAt;
    }

    /**
     * End a torn last line, or the next record appended would join it and
     * both would be unreadable on the following load. (Written through write(), so one from before worked lines
     * keeps its time.)
     */
    private endTornLine(file: string, writtenAt: number) {
        try {
            if (this.workedAt === undefined) appendFileSync(file, "\n" + redactedJson({ t: "worked", at: writtenAt }) + "\n");
            else appendFileSync(file, "\n");
            noteSessionWrite(file);
            this.workedAt ??= writtenAt;
            this.savedWorkedAt ??= writtenAt;
        } catch {
            // read-only file: nothing will be appended either
        }
    }

    private takeMessage(l: Extract<Line, { t: "msg" }>, size: number, kept: WeakMap<Message, number>) {
        const m = l.m as Message | undefined;
        if (!m) return;
        // Added to its digest, read from one (digestWith: as a digest of them all).
        if (this.digest) this.digest = digestWith(this.digest, m);
        else {
            this.messages.push(m);
            kept.set(m, size);
        }
    }

    /** One line read from its file (savedLine), as what it recorded was: only what's well formed. */
    private take(l: Line) {
        switch (l.t) {
            case "compact": return this.takeCompact(l);
            case "rewind":
                this.messages = this.messages.slice(0, l.count);
                this.notices = noticesUpTo(this.notices, l.count);
                return this.dropBackendsAfter(l.count);
            case "withdraw": return this.unsay(l.index);
            case "notice": {
                const n = turnNotice(l);
                if (n) addNotice(this.notices, n);
                return;
            }
            case "imagesRefused":
                for (const i of l.indexes) if (this.messages[i]) markRefused(this.messages[i]!, l.model);
                return;
            case "backend": return this.takeBackend(l);
            case "parked": return this.takeParked(l);
            case "account": return this.takeAccount(l);
            case "model": this.model = l.model; return;
            case "fastMode": if (typeof l.enabled === "boolean") this.fastMode = this.savedFastMode = l.enabled; return;
            case "title": this.title = l.title; return;
            case "workdir": this.workdir = typeof l.path === "string" && l.path ? l.path : undefined; return;
            case "made": if (typeof l.path === "string" && l.path && typeof l.at === "number" && !this.made.some((m) => m.path === l.path && m.at === l.at)) this.made.push({ path: l.path, at: l.at }); return;
            case "unmade": this.made = this.made.filter((m) => !(m.path === l.path && m.at === l.at)); return;
            case "madeScanned": this.madeScanned = true; return;
            case "goal": this.goal = validGoal(l.goal); return;
            case "plan": if (typeof l.id === "string" && typeof l.text === "string") this.plans = [...this.plans.filter((p) => p.id !== l.id), { id: l.id, text: l.text, at: typeof l.at === "number" ? l.at : 0 }].slice(-PLANS_KEPT); return;
            case "planLink": if (validLink(l.link)) this.planLinks = [...this.planLinks, l.link].slice(-PLANS_KEPT); return;
            case "suggestion": {
                const r = validRecord(l.s);
                if (r) keepSuggestion(this.suggestions, r);
                return;
            }
            case "tagged": if (Array.isArray(l.keys)) for (const k of l.keys) if (typeof k === "string") this.tagged.add(k); return;
            case "import": this.imported = { source: l.source, id: l.id, startedAt: l.startedAt, importedAt: l.importedAt, messages: l.messages, omitted: l.omitted, ...(l.inherited === true ? { inherited: true as const } : {}) }; return;
            case "usage": {
                const u = validUsage(l);
                if (u) this.accumulate(u.model, u.usage, u.cost, l.unknown === true);
                return;
            }
            case "bgtask": {
                const task = validTask(l.task);
                if (task) this.backgroundTasks.set(task.id, task);
                return;
            }
            case "report": return this.takeReport(l);
            case "schedules":
                if (!Array.isArray(l.jobs)) return;
                this.schedules = l.jobs.map(validJob).filter((j): j is ScheduledJob => Boolean(j));
                this.savedSchedules = JSON.stringify(this.schedules);
        }
    }

    private takeCompact(l: Extract<Line, { t: "compact" }>) {
        this.segments++;
        this.lastCompactKept = l.kept === true;
        this.messages = [];
        this.notices = [];
        this.backends.clear();
        this.backendPlaces.clear();
        this.parked = [];
        this.summary = l.summary;
    }

    private takeBackend(l: Extract<Line, { t: "backend" }>) {
        if (typeof l.provider !== "string") return;
        if (typeof l.id === "string" && l.id) this.backends.set(l.provider, this.threadOf(l, l.id));
        else this.backends.delete(l.provider);
        if (l.id && typeof l.folder === "string") this.backendPlaces.set(l.provider, { folder: l.folder, ...(typeof l.history === "string" && l.history ? { history: l.history } : {}) });
        else this.backendPlaces.delete(l.provider);
        // The thread is the session's again (taken up, or going on after a torn switch away): not parked.
        if (typeof l.id === "string" && l.id) this.parked = this.parked.filter((p) => p.provider !== l.provider || p.session.id !== l.id);
    }

    private takeParked(l: Extract<Line, { t: "parked" }>) {
        if (typeof l.provider !== "string" || typeof l.folder !== "string" || !l.folder) return;
        // By its home: a later line there (the same thread moved, or none any longer) takes its place.
        this.parked = this.parked.filter((p) => p.provider !== l.provider || p.place.folder !== l.folder);
        if (typeof l.id === "string" && l.id) this.parked.push({
            provider: l.provider,
            place: { folder: l.folder, ...(typeof l.history === "string" && l.history ? { history: l.history } : {}) },
            session: this.threadOf(l, l.id),
        });
    }

    /** The CLI thread a line names. */
    private threadOf(l: Extract<Line, { t: "backend" | "parked" }>, id: string): BackendSession {
        return { id, synced: typeof l.synced === "number" ? l.synced : this.messageCount, ...(l.fork === true ? { fork: true } : {}), ...(typeof l.canFork === "boolean" ? { canFork: l.canFork } : {}), ...(typeof l.unsent === "string" && l.unsent ? { unsent: l.unsent } : {}) };
    }

    private takeAccount(l: Extract<Line, { t: "account" }>) {
        if ((l.provider !== "claude-code" && l.provider !== "codex") || !validAccountId(l.id)) return;
        // A thread with no home recorded is Default's (it predates accounts): another account's can't be it. One
        // with its home recorded stays: a switch that couldn't keep it wrote that first (setAccount), and the
        // next turn resumes it only where its CLI finds it (backendSession), so a torn write can't bind it to
        // another home's history. Its named instances' stay too: older versions recorded no home for them, and nothing
        // of the switch; the next turn sees whose they are.
        if (this.accountId(l.provider) !== l.id && !this.backendPlaces.has(l.provider)) this.backends.delete(l.provider);
        this.accounts[l.provider] = l.id;
    }

    private takeReport(l: Extract<Line, { t: "report" }>) {
        if (typeof l.id !== "string" || typeof l.at !== "number") return;
        const key = reportKey({ id: l.id, startedAt: l.at });
        if (typeof l.text === "string") this.heldReports.set(key, l.text);
        else this.heldReports.delete(key);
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
