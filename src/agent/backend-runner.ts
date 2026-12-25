// A turn an agent CLI runs (Claude Code, Codex, …): what it's sent, what it reports, and its place in the conversation.
import { effortFor } from "../config/settings";
import { basename } from "path";
import { TurnMessages, type TurnMessagesHost, type UndeliveredNote } from "./backend-messages";
import { BackendAsks, type BackendAsksHost } from "./backend-asks";
import { BackendStream, type BackendStreamHost } from "./backend-stream";
import { instructionsLoadedHooks } from "./session-hooks";
import { ProviderError, textOf, type Message, type ImagePart, type PdfPart, type UserContent, type AssistantMessage, type ModelInfo } from "../providers/types";
import { agentCli, baseCli, sameCli } from "../backends/defs";
import { accountPlace, hasAccounts, type AccountPlace } from "../providers/accounts";
import { stoppedTasksNotice, backendActionsNote, REPORT_ACTIONS_CHARS } from "./backend-events";
import { limitNotice } from "../backends/limits";
import { isAbort } from "./request-errors";
import { loadAgentSecrets } from "../providers/agent-env";
import { noteCompactAt } from "../backends/compact-at";
import { redact } from "../util/redact";
import { getProvider } from "../providers/registry";
import { hookApplies, isAsync, runInBackground, runHandler } from "./hooks";
import type { BackendTurn, AgentBackendClient, BackendWake, SessionHost, TurnSink, BackendResult, SessionEvent } from "../backends/types";
import { handoffTranscript } from "./compact";
import { withoutStateNotes, reminder, GOAL_COMMAND, type StateKind } from "./turn-notes";
import { forBackend, readsPdf } from "../providers/files";
import { withContext } from "./side-chat";
import type { Agent, TurnEndReason, AgentEvent, AgentOptions } from "./agent";
import type { NativeGoal } from "./goal";
import type { ToolCalls } from "./tool-calls";
import type { ContextUse } from "./context-use";
import type { NoticeData } from "../server/protocol/timeline";
import type { ApprovedMcpServers } from "../mcp/manager";
import type { AgentHooks } from "./agent-hooks";
import type { ServedTools } from "./served-tools";
import type { Session } from "./session";
import type { SignInWatch } from "./sign-in-watch";
import type { ToolState } from "../tools/types";
import type { SubAgents } from "./sub-agents";

/** What it needs of the agent. */
interface BackendRunnerNeeds {
    backendTurn(signal: AbortSignal, session: SessionHost, sink: TurnSink): Omit<BackendTurn, "prompt" | "images" | "resumeId">;
    readonly calls: Pick<ToolCalls, "diagnoseBackendEdits">;
    readonly context: Pick<ContextUse, "compacted" | "emptied" | "preCompact" | "requested">;
    readonly disposed: boolean;
    dropStateNote(kind: StateKind): void;
    emit(e: AgentEvent): void;
    endNotice(level: "warn" | "error", message: string, data?: NoticeData): void;
    fastMode(): boolean;
    freshApprovals(base: { approvedMcpServers?: ApprovedMcpServers }): ApprovedMcpServers | undefined;
    readonly hooks: Pick<AgentHooks, "hookStop" | "run" | "services" | "settings" | "tellStop">;
    interrupted(_duringTools: boolean): TurnEndReason;
    keptNotice(message: string): void;
    noteLimit(limit: BackendResult["limit"]): void;
    noteStop(unanswered: boolean): void;
    readonly model: ModelInfo;
    readonly o: Pick<AgentOptions, "context" | "host" | "isSubagent" | "maxTurns" | "mode" | "settings" | "subagent">;
    readonly oneShot: boolean;
    readonly served: Pick<ServedTools, "serves">;
    readonly session: Session;
    sessionEvent(e: SessionEvent, hostAccount: string): void;
    readonly signIns: Pick<SignInWatch, "newTurn">;
    readonly state: Pick<ToolState, "cwd" | "wakes">;
    readonly subagents: Pick<SubAgents, "delegations" | "deliverTasks" | "reportsBack" | "whenTasksEnd">;
    tellQueued(): void;
    readonly thisRun: { over: boolean };
}

export type BackendRunnerHost = BackendRunnerNeeds & BackendAsksHost & TurnMessagesHost & BackendStreamHost;

/** One turn a CLI runs: who asked what, and what its next round sends. */
interface BackendTurnRun {
    backend: AgentBackendClient;
    signal: AbortSignal;
    woken: boolean;
    adopt?: string;
    provider: string;
    name: string;
    place: AccountPlace | undefined;
    /** The prompt as it was sent; `prompt` is this round's (a Stop hook's, from the second on). */
    text: string;
    asked: Pick<BackendTurn, "request" | "requestAfter">;
    asks: BackendAsks;
    base: ReturnType<Agent["backendTurn"]>;
    prompt: string;
    images: ImagePart[];
    documents: PdfPart[];
    promptIndex: number;
    stopRounds: number;
    /** This round's turn is one the CLI started by itself. */
    adopted: boolean;
}

/** Where a CLI's own session is taken up, and how much of the conversation it has. */
type BackendPlaceToResume = { id: string; synced: number; unsent?: string };

export class BackendRunner {
    readonly stream: BackendStream;

    /**
     * The backends this agent ran turns on, each of which may keep a CLI process for its session (release). Not just
     * the current client: a switch of model, provider or account (a new client) leaves the old one's process, and what
     * runs in it, until the agent is done.
     */
    private readonly used = new Set<AgentBackendClient>();

    /** Turns run, so a turn's session host can tell when it's no longer the running one's. */
    private turns = 0;

    /** The folder the CLI's last turn here ran in (BackendTurn.cwd). */
    private cliFolder?: string;

    /**
     * The folder the CLI's latest turn started in: its commands run there until its next turn, wherever Cavvy's
     * EnterWorktree has moved the session meanwhile (a sub-agent it left running too), so what it asks about is checked there.
     */
    runningIn?: string;

    constructor(private readonly host: BackendRunnerHost) {
        this.stream = new BackendStream(host);
    }

    private usedOn(which: (provider: string | undefined) => boolean): AgentBackendClient[] {
        return [...this.used].filter((b) => which((b as { def?: { id?: string } }).def?.id));
    }

    /** Whether `provider`'s CLI ran here, under any of its named instances. */
    ranOn(provider: string): boolean {
        return this.usedOn((p) => sameCli(p, provider)).length > 0;
    }

    /** Let go of the CLI processes kept for the session: `provider`'s CLI's (its named instances' too), or all, with this agent done. */
    async release(provider?: string): Promise<void> {
        const going = this.usedOn((p) => provider === undefined || sameCli(p, provider));
        if (provider === undefined) this.used.clear();
        await Promise.all(going.map((b) => b.release?.(this.host.session.meta.id).catch(() => undefined)));
    }

    /** The goal `provider`'s CLI has going, paused in the process kept for the session. Throws when it didn't take the pause. */
    async pauseGoal(provider: string): Promise<NativeGoal | undefined> {
        for (const b of this.usedOn((p) => p === provider)) {
            const g = await b.pauseGoal?.(this.host.session.meta.id);
            if (g) return g;
        }
        return undefined;
    }

    /** What a turn a CLI took by itself said, asked of each at once. */
    wakeReports(w: BackendWake): Promise<string | undefined>[] {
        return [...this.used].map(async (b) => b.wakeReport?.(w).catch(() => undefined));
    }

    /** The mode changed: a process kept with no turn of ours (all but `running`'s) can start one by itself, so it has to know. */
    idleMode(running?: AgentBackendClient) {
        for (const b of this.used) if (b !== running) b.setIdleMode?.();
    }

    /**
     * The prompt for a backend turn. A new backend session gets the
     * conversation so far (it may have started on another model); a resumed
     * one gets what other models said since its last turn.
     */
    private backendPrompt(text: string, promptIndex: number, resume?: { id: string; synced: number; unsent?: string }): string {
        // What it wasn't sent before its place (an adopted turn moved it past that): first, as it happened first.
        const body = this.missedPrompt(text, promptIndex, resume);
        return resume?.unsent ? `${resume.unsent}\n\n${body}` : body;
    }

    /**
     * What a backend session missed, from its place to the prompt. A note sending again what a turn ended before taking
     * (#438) isn't for a catch-up that has those messages (a new thread's whole conversation, a place from before them):
     * they'd go twice. Nor is what this very session asked the user, written after its place (askedLater): it was told
     * the answer.
     */
    private missedMessages(promptIndex: number, resume?: { id: string; synced: number }): Message[] {
        const from = resume ? resume.synced : 0;
        // A side chat's CLI joins with the other session's conversation before its own.
        const all = withContext(resume ? undefined : this.host.o.context?.(), this.host.session.messagesSince(from).slice(0, Math.max(0, promptIndex - from)));
        const has = (t: string) => all.some((x) => x.role === "user" && !x.meta?.resends && ((x.content[0]?.type === "text" && x.content[0].text === t) || textOf(x) === t));
        const own = (m: Message) => resume !== undefined && m.role === "user" && m.meta?.asked?.provider === this.host.model.provider && m.meta.asked.thread === resume.id;
        return all.filter((m) => !own(m) && !(m.role === "user" && m.meta?.resends?.length && m.meta.resends.every(has)));
    }

    /**
     * A prompt's images and PDFs, after those of the notes a catch-up sends again (missedMessages): they go with it, as
     * the messages they were in would have.
     */
    private withResentMedia(images: ImagePart[], documents: PdfPart[], promptIndex: number, resume?: { id: string; synced: number }): { images: ImagePart[]; documents: PdfPart[] } {
        const resent = forBackend(this.missedMessages(promptIndex, resume).flatMap((m) => (m.role === "user" && m.meta?.resends ? m.content.filter((p) => p.type === "image" || (p.type === "file" && p.kind === "pdf")) : [])), readsPdf(this.host.model));
        return { images: [...resent.images, ...images], documents: [...resent.documents, ...documents] };
    }

    private missedPrompt(text: string, promptIndex: number, resume?: { id: string; synced: number }): string {
        const missed = this.missedMessages(promptIndex, resume).map(withoutStateNotes);
        // Only that its last turn was stopped, which it never heard (Cavvy stopped or died part way), and
        // Cavvy's notes to it since (a message that missed that turn): said plainly, not as another model's turn.
        if (resume && missed.length && missed.every((m) => m.role === "user" && (m.meta?.kind === "interrupt" || m.meta?.kind === "reminder"))) {
            const kinds = missed.map((m) => (m.role === "user" ? m.meta?.kind : undefined));
            // What a CLI asked the user can have files with it; the images of the rest go beside the prompt (withResentMedia).
            const notes = missed.filter((_, i) => kinds[i] === "reminder").map((m) => (m.role === "user" && m.meta?.asked ? forBackend(m.content, false).text : textOf(m)));
            return [...(kinds.includes("interrupt") ? [reminder(BACKEND_CUT_OFF).text] : []), ...notes, text].join("\n\n");
        }
        const { text: transcript, shortenedChars } = handoffTranscript(missed, 60_000);
        if (!transcript && !shortenedChars) return text;
        const intro = !resume
            ? "This conversation started before you joined it (with another model, or before the history was compacted or rewound). Here it is so far:"
            : missed.some((m) => m.role === "assistant")
              ? "While another model or account answered in this session, the conversation went on. Here is what happened since your last turn:"
              : "These messages went unanswered. Treat interrupted requests as context only.";
        const shortened = shortenedChars ? ` Parts of it were shortened or left out (${shortenedChars} characters); the user's messages are given whole where they fit.` : "";
        return `<conversation-so-far>\n${intro}${shortened}\n\n${transcript}\n</conversation-so-far>\n\n${text}`;
    }

    /**
     * What Cavvy put before the user's words in a backend prompt (the conversation so far, its notes): kept apart
     * (BackendTurn.preamble), so the prompt still goes as the user's own message. Marked synthetic, Claude Code 2.1.304
     * records it as not the user's ("[MESSAGE FROM NON-USER SOURCE …]"), and the model may refuse what they asked.
     */
    private preamble(sent: string, own: string): Pick<BackendTurn, "preamble"> {
        return sent !== own && sent.endsWith(own) && sent.length > own.length ? { preamble: sent.slice(0, sent.length - own.length) } : {};
    }

    /** `woken`: the turn is for wakes, so its prompt carries others' words (see BackendTurn.synthetic). */
    async runBackend(backend: AgentBackendClient, parts: UserContent[], signal: AbortSignal, woken = false, adopt?: BackendWake): Promise<TurnEndReason> {
        // A wake while the backend works is offered to it as a message the user queued is (Codex steers with it at once).
        const stopWaking = this.host.o.isSubagent ? undefined : this.host.state.wakes?.onReady(() => this.host.tellQueued());
        // A message of the user's own: what it runs into is pointed out afresh, whatever was pointed out or put off before.
        if (!woken) this.host.signIns.newTurn();
        try {
            return await this.runBackendTurn(backend, parts, signal, woken, adopt?.ref);
        } finally {
            stopWaking?.();
            this.stream.runEnded();
            // Written after the backend sync cursor: a resumed CLI must see this
            // on its next prompt, including after reopening or switching models.
            if (this.backendStopReminders.length) {
                this.host.session.push({ role: "user", content: [reminder(this.backendStopReminders.splice(0).join("\n"))], meta: { kind: "reminder", ended: true } });
            }
            // Messages its turn ended before taking: a note of their own, which says what it sends again.
            if (this.undeliveredNotes.length) {
                const notes = this.undeliveredNotes.splice(0);
                this.host.session.push({ role: "user", content: [reminder(notes.map((n) => n.text).join("\n")), ...notes.flatMap((n) => [...n.images, ...n.documents])], meta: { kind: "reminder", resends: notes.flatMap((n) => n.resends), ended: true } });
            }
        }
    }

    private backendStopReminders: string[] = [];

    /** Messages the backend's turn ended before taking (TurnSink.undelivered): for its next prompt. */
    private readonly undeliveredNotes: UndeliveredNote[] = [];

    /** An adopted turn running: what its CLI wasn't sent, carried with each move of its place (SessionHost.sessionId). */
    private adoptedUnsent?: { provider: string; text: string };

    /** How a backend runs Cavvy's hooks: whole events (Codex's items), or one handler Claude Code calls back for. */
    private backendHooks(signalOf: AbortSignal | (() => AbortSignal)): Pick<SessionHost, "hooks" | "hookHandler"> {
        const current = () => (typeof signalOf === "function" ? signalOf() : signalOf);
        return {
            hooks: (event, payload) => this.host.hooks.run(event, payload, current()),
            hookHandler: async (event, h, input, sig) => {
                // As Cavvy's own hooks: its session (Claude Code's own id beside it), and `if` applied here.
                const sub = this.host.o.subagent;
                const full: Record<string, unknown> = { ...input, hook_event_name: event, backend_session_id: input.session_id, session_id: sub?.parentSessionId ?? this.host.session.meta.id, ...(sub && input.agent_id === undefined ? { agent_id: this.host.session.meta.id, agent_type: sub.type } : {}) };
                const cwd = typeof input.cwd === "string" ? input.cwd : this.host.state.cwd;
                if (!hookApplies(h, event, full, cwd)) return { kind: "none" };
                // Claude Code waits for its callback: an async hook answers at once and goes on in the background.
                const signal = current();
                if (isAsync(h)) {
                    runInBackground(h, event, full, cwd, this.host.hooks.services(signal));
                    return { kind: "none" };
                }
                const r = await runHandler(h, event, full, cwd, this.host.hooks.services(AbortSignal.any([signal, sig])));
                if (r.kind === "error") this.host.emit({ type: "notice", level: "warn", message: r.message });
                if (r.kind === "output" && typeof r.json?.systemMessage === "string") this.host.emit({ type: "notice", level: "info", message: r.json.systemMessage });
                return r;
            },
        };
    }

    /** `adopt`: the turn the CLI started by itself to take (BackendTurn.adopt), sending nothing. */
    private async runBackendTurn(backend: AgentBackendClient, parts: UserContent[], signal: AbortSignal, woken: boolean, adopt?: string): Promise<TurnEndReason> {
        const t = await this.beginTurn(backend, parts, signal, woken, adopt);
        const { provider } = t;
        while (true) {
            let result: BackendResult;
            try {
                result = await this.sendRound(t);
            } catch (e) {
                if (isAbort(e, signal)) return this.host.interrupted(false);
                this.host.endNotice("error", redact((e as Error).message || String(e)));
                this.host.emit({ type: "turn_end", reason: "error" });
                return "error";
            }
            const next = this.stoppedRound(t, result) ?? (await this.keptGoing(t, result)) ?? this.endBackendTurn(provider, "done");
            if (next !== "again") return next;
        }
    }

    /** Everything a turn needs before its first round: who's asked, how messages reach it, and what's sent. */
    private async beginTurn(backend: AgentBackendClient, parts: UserContent[], signal: AbortSignal, woken: boolean, adopt?: string): Promise<BackendTurnRun> {
        this.used.add(backend);
        // Its first request goes with the prompt.
        this.stream.requestAt = Date.now();
        this.host.context.requested();
        const provider = this.host.model.provider;
        const name = getProvider(provider)?.name ?? provider;
        const place = this.backendPlace(provider);
        const promptIndex = this.host.session.messageCount - 1;
        const { text, images, documents } = forBackend(parts, readsPdf(this.host.model));
        // The session's side. Still made per turn for the backends that run a process per turn (its permission
        // answers end this turn); a live CLI session keeps the last turn's between turns (#219). Once this agent's
        // run is over (or another started), what's asked is the session's (a background sub-agent's prompt or
        // hook), not this turn's, which may have been stopped.
        const seq = ++this.turns;
        /** This turn's run, over for good once it ends (whatever runs after it: an API model's turn isn't counted in `turns`). */
        const run = this.host.thisRun;
        const over = () => run.over || this.turns !== seq;
        const asks = new BackendAsks(this.host, { provider, name, signal, over });
        const messages = new TurnMessages(this.host, { signal, over, runOver: () => run.over, record: (said) => this.recordBackendTurn(provider, name, said) }, this.undeliveredNotes);
        const sink: TurnSink = {
            ...messages.sink(),
            askWhileWorking: asks.whileWorking(),
            emit: (e) => this.stream.emit(e),
            // Saved past the sync cursor (see runBackend), so the next turn is sent them, after a restart too.
            diagnose: (paths) => this.host.calls.diagnoseBackendEdits(paths, signal),
        };
        // A stop from Cavvy's checks of a tool it serves the backend (a hook, a PermissionRequest interrupt) ends the backend's turn, as a stop on its own call does.
        const stopper = new AbortController();
        this.host.served.serves({
            declined: (...said) => asks.servedDeclined(...said),
            stop: () => {
                asks.declined = true;
                stopper.abort();
            },
        });
        // A secret variable another Cavvy saved since this one read them (a CLI is started synchronously).
        await loadAgentSecrets(this.host.model.provider);
        const base = this.host.backendTurn(AbortSignal.any([signal, stopper.signal]), this.sessionHost(asks, provider, place), sink);
        this.runningIn = base.cwd;
        // The user's own message, for the skills it names: its first part, not the files and notes after it.
        // A sub-agent's task is the parent model's words, not the user's: it runs no skill the model may not.
        // Nor does a wake's, which quotes others (a PR comment's /name or $name).
        const first = !this.host.o.isSubagent && !woken && parts[0]?.type === "text" && text.startsWith(parts[0].text) ? parts[0].text : undefined;
        const asked = { request: first, requestAfter: first === undefined ? undefined : text.slice(first.length) };
        return { backend, signal, woken, adopt, provider, name, place, text, asked, asks, base, prompt: text, images, documents, promptIndex, stopRounds: 0, adopted: false };
    }

    /** The session as its CLI sees it: its cards, its mode, and where it reports what isn't the turn's own. */
    private sessionHost(asks: BackendAsks, provider: string, place: AccountPlace | undefined): SessionHost {
        const hostAccount = this.host.session.accountId(provider);
        return {
            ...this.backendHooks(asks.signal),
            ...asks.cards(),
            mode: () => this.host.o.mode.get(),
            fastMode: () => this.host.fastMode(),
            effort: () => effortFor(this.host.model, this.host.o.settings().effort),
            onScreen: () => this.host.o.host.ui.onScreen?.() ?? true,
            setMode: (m) => {
                if (this.host.o.mode.get() !== m) this.host.o.mode.set(m);
                // The CLI's own change: its model knows, and a note of an earlier one not sent yet would say otherwise.
                this.host.dropStateNote("mode");
            },
            usage: (u, o) => this.stream.usage(u, o),
            context: (tokens, window) => this.stream.context(tokens, window),
            compactsAt: (r) => {
                noteCompactAt(r);
                this.host.emit({ type: "compacts_at" });
            },
            // An adopted turn's move of its place carries what it wasn't sent, in the same line (adoptedUnsent).
            sessionId: (id, canFork) => {
                asks.thread = id;
                this.host.session.setBackendSession(provider, id, this.host.session.messageCount, place, this.adoptedUnsent?.provider === provider ? this.adoptedUnsent.text : undefined, canFork);
            },
            limits: (limits, partial, full) => this.stream.emit({ type: "limits", limits, partial, ...(full ? { full } : {}) }),
            emitSession: (e) => this.host.sessionEvent(e, hostAccount),
            // Not once disposed: a wake its backend reports late (its label was still being read) isn't the session's
            // that took its place (the TUI's /new keeps the same host).
            onWake: (w) => {
                if (!this.host.disposed) this.host.o.host.wake?.(w);
            },
        };
    }

    /** What this round sends. The conversation so far goes beside a /goal (goalContext), so the command stays the whole prompt. */
    private toSend(t: BackendTurnRun, resume?: BackendPlaceToResume): Pick<BackendTurn, "prompt" | "goalContext" | "preamble" | "synthetic" | "request" | "requestAfter"> {
        const sent = GOAL_COMMAND.test(t.text) && t.prompt === t.text
            ? { prompt: t.prompt, goalContext: this.backendPrompt("", t.promptIndex, resume).trim() || undefined }
            : { prompt: this.backendPrompt(t.prompt, t.promptIndex, resume) };
        return { ...sent, ...this.preamble(sent.prompt, t.prompt), synthetic: t.woken, ...(t.prompt === t.text ? t.asked : {}) };
    }

    /** One prompt to the CLI, or the turn it began by itself, until it stops. A session it can't continue is started again. */
    private async sendRound(t: BackendTurnRun): Promise<BackendResult> {
        const { backend, provider, base } = t;
        const { session } = this.host;
        const resume = this.backendResume(provider, t.place);
        // Until it says its id: the one resumed (a fork gets its own).
        t.asks.thread = resume?.fork ? undefined : resume?.id;
        this.host.emit({ type: "request_start" });
        // A sub-agent kept going (a Stop hook) takes up a speed change since.
        const sent = this.toSend(t, resume);
        // An adopted turn is the first round only: a Stop hook's "keep going" is a prompt of ours.
        const adopting = t.adopt !== undefined && t.stopRounds === 0;
        // What the CLI hasn't been sent of the conversation before the turn it started (another model's
        // turns, Cavvy's notes): nothing goes with that turn, so if it moves the CLI's place past them
        // (sessionId), they go with the next prompt.
        const unsent = adopting ? this.backendPrompt("", t.promptIndex, resume).trim() : "";
        const placed = session.backends.get(provider);
        /** Where its place was before this call: back there if the CLI refuses the prompt (refusedBackendTurn). */
        let syncedBefore = placed?.synced;
        t.adopted = adopting;
        if (adopting) this.adoptedUnsent = { provider, text: unsent };
        this.stream.tookPrompt = false;
        const media = adopting ? { images: t.images, documents: t.documents } : this.withResentMedia(t.images, t.documents, t.promptIndex, resume);
        let result: BackendResult | undefined;
        try {
            result = await backend.runTurn({ ...base, approvedMcpServers: this.host.freshApprovals(base), fastMode: this.host.fastMode(), ...sent, ...media, resumeId: resume?.id, forkSession: resume?.fork, ...(adopting ? { adopt: t.adopt } : {}) });
        } finally {
            this.adoptedUnsent = undefined;
            const now = session.backends.get(provider);
            const moved = now !== undefined && (now.id !== placed?.id || now.synced !== placed?.synced);
            if (adopting) {
                // Its place moves past what it wasn't sent: as it said its session id (that line carried it
                // already), or at the turn's end (endBackendTurn's sync, after this). Not if it threw before
                // its place moved: then that is still after its place.
                if (result || moved) session.setBackendUnsent(provider, unsent || undefined);
            } else if (resume?.unsent && this.stream.tookPrompt) {
                // A prompt of ours carried what was waiting, and the CLI took it (it answered): that's sent.
                session.consumeBackendUnsent(provider, resume.unsent);
            }
        }
        if (result.resumeFailed && !adopting && !base.signal.aborted) {
            // Gone, or made in another folder: start a new one with this conversation as context.
            session.forgetBackendSession(provider);
            this.tellStartedAgain(t, result);
            syncedBefore = undefined;
            result = await backend.runTurn({ ...base, approvedMcpServers: this.host.freshApprovals(base), fastMode: this.host.fastMode(), ...this.toSend(t), ...this.withResentMedia(t.images, t.documents, t.promptIndex), resumeId: undefined });
        }
        this.cliFolder = base.cwd;
        if (result.refused && !adopting) this.refusedBackendTurn(provider, syncedBefore);
        return result;
    }

    /** Why the CLI goes on in a new session of its own. */
    private tellStartedAgain({ provider, name, base }: BackendTurnRun, failed: BackendResult) {
        const why = redact(failed.error ?? `Couldn't continue the earlier ${name} session`);
        // The pill says what happened; what the CLI said folds under it.
        const said = why.replace(/^Couldn't resume the [^:]+ session:\s*/, "");
        // The session moved (into a worktree, or back): an agent whose sessions belong to their folder (Grok) can't take its own along.
        const moved = this.cliFolder !== undefined && this.cliFolder !== base.cwd;
        // An info notice shows its message, on one line (a title and folded text are a warning's).
        if (moved) this.host.emit({ type: "notice", level: "info", message: `${name} continues in a new session in ${basename(base.cwd)}, with this conversation as context.`, data: { source: provider } });
        // The CLI no longer supports a native copy: the fork continues from the saved conversation.
        else if (failed.forkUnsupported) this.host.emit({ type: "notice", level: "info", message: `${name} continues this fork in a new session, with the conversation so far as context.`, data: { source: provider } });
        else {
            const title = /no conversation found/i.test(said) ? "Session not found · started a new one" : "Couldn't resume · started a new one";
            this.host.emit({ type: "notice", level: "warn", message: `${why}. Starting a new one with this conversation as context.`, data: { source: provider, title, text: said === why ? `${why}.` : `\`${said}\`` } });
        }
    }

    /** Keeps what the CLI did, and ends the turn if it was stopped, declined or failed. */
    private stoppedRound(t: BackendTurnRun, result: BackendResult): TurnEndReason | undefined {
        const { provider, name, signal } = t;
        this.recordBackendTurn(provider, name, result);
        this.host.noteStop(Boolean(result.unanswered));
        // Whether the CLI had this prompt: not one it refused, or that was stopped before it went (refused too).
        // One the CLI started by itself (adopted): it had it, whatever it said.
        const delivered = t.adopted || !result.refused;
        if (result.reason === "aborted" || signal.aborted) {
            if (this.host.hooks.hookStop && !signal.aborted) return this.stoppedByHook(provider, delivered);
            const r = t.asks.declined ? this.endBackendTurn(provider, "denied", delivered) : this.host.interrupted(false);
            // Only past a prompt the CLI had: one stopped before it went goes again with the next.
            if (delivered) this.syncBackend(provider);
            return r;
        }
        if (t.asks.declined) return this.endBackendTurn(provider, "denied", delivered);
        if (result.reason === "error") {
            this.host.noteLimit(result.limit);
            // On the plan's limit, the card says whose and until when, and offers another account.
            const limit = result.limit && limitNotice(provider, this.host.session.accountId(provider), undefined, result.limit);
            this.host.endNotice("error", redact(result.error || `${name} stopped with an error.`), limit ? { source: provider, limit } : undefined);
            return this.endBackendTurn(provider, "error", delivered);
        }
        if (result.reason === "max_turns") {
            this.host.endNotice("warn", `Stopped after ${this.host.o.maxTurns ?? "the maximum"} model turns (max turns).`);
            return this.endBackendTurn(provider, "max_turns");
        }
        return undefined;
    }

    private stoppedByHook(provider: string, delivered?: boolean): TurnEndReason {
        this.host.hooks.tellStop();
        return this.endBackendTurn(provider, "blocked", delivered);
    }

    /** Stop hooks (SubagentStop, for a sub-agent): one that asks for more, three times at most, makes the next round's prompt. */
    private async keptGoing(t: BackendTurnRun, result: BackendResult): Promise<"again" | TurnEndReason | undefined> {
        // A sub-agent's turn ends with SubagentStop, as one Cavvy runs does.
        const stopEvent = this.host.o.isSubagent ? "SubagentStop" : "Stop";
        if (!this.host.hooks.settings().hooks?.[stopEvent]?.length || t.stopRounds >= 3) return undefined;
        const sub = this.host.o.subagent;
        const h = await this.host.hooks.run(stopEvent, { ...(sub ? { description: sub.description } : {}), stop_hook_active: t.stopRounds > 0, last_assistant_message: result.text, last_message: result.text }, t.signal);
        if (this.host.hooks.hookStop) return this.stoppedByHook(t.provider);
        if (!h?.blocked) return undefined;
        t.stopRounds++;
        const notes = this.undeliveredNotes.splice(0);
        t.prompt = reminder([`A ${stopEvent} hook asked you to keep going:\n${redact(h.blocked)}`, ...this.backendStopReminders.splice(0), ...notes.map((n) => n.text)].join("\n\n")).text;
        // The images and PDFs of the messages in those notes go with it, as they would have with the next prompt (#304).
        const media = notes.flatMap((n) => [...n.images, ...n.documents]);
        ({ images: t.images, documents: t.documents } = forBackend(media, readsPdf(this.host.model)));
        this.host.session.push({ role: "user", content: [{ type: "text", text: t.prompt }, ...media], meta: { kind: "reminder" } });
        t.promptIndex = this.host.session.messageCount - 1;
        this.syncBackend(t.provider, 1);
        return "again";
    }

    /** The turn in this session's history, as text: other models (and /export) see what the backend said and did. */
    private recordBackendTurn(provider: string, name: string, r: BackendResult) {
        if (r.backgroundStopped?.length) {
            // The model hears all of it; the user sees a short line, the tasks' names folded under it.
            this.backendStopReminders.push(`Cavvy stopped these ${name} background tasks: ${r.backgroundStopped.join("; ")}. They are no longer running and will not produce further results. Restart them only if still needed; do not wait for their old task IDs.`);
            const notice = stoppedTasksNotice(r.backgroundStopped);
            this.host.session.recordNotice("warn", notice.text, { details: notice.details });
        }
        // What a sub-agent reports to its parent. An action note alone isn't an answer. One a hook kept going may have
        // nothing to add: what it said before that is still its answer.
        if (this.host.o.isSubagent) {
            const before = this.backendReport;
            this.backendReport = {
                answer: redact((r.answer ?? r.text).trim()) || (before?.answer ?? ""),
                note: r.actions.length ? redact(backendActionsNote(name, r.actions, REPORT_ACTIONS_CHARS)) : (before?.note ?? ""),
            };
        }
        const content: AssistantMessage["content"] = [];
        if (r.text.trim()) content.push({ type: "text", text: r.text });
        if (r.actions.length) content.push({ type: "text", text: backendActionsNote(name, r.actions) });
        if (!content.length) return;
        this.backendSaid = redact(r.text);
        this.host.session.push({ role: "assistant", content, provider, model: this.host.model.id, stopReason: r.reason === "done" ? "end_turn" : "other" });
    }

    /** The last backend turn's own words: its message in the history also lists what it did. */
    backendSaid?: string;

    /** The last backend turn as its report, when this agent is a sub-agent on a backend. */
    backendReport?: { answer: string; note: string };

    /** Where a CLI backend's sessions live (its account's home and history); other backends have none. */
    private backendPlace(provider: string): AccountPlace | undefined {
        if (!hasAccounts(provider)) return undefined;
        return accountPlace(provider, this.host.session.accountId(provider));
    }

    private backendResume(provider: string, place: AccountPlace | undefined) {
        const hadSession = this.host.session.backends.has(provider);
        const resume = this.host.session.backendSession(provider, place);
        if (hadSession && !resume) {
            const name = getProvider(provider)?.name ?? provider;
            const message = `${name}'s account folder changed. Starting a new ${name} thread with this conversation as context.`;
            this.host.keptNotice(message);
        }
        return resume;
    }

    /*
     * The catch-up cursor: how much of this session a CLI's native session has (BackendSession.synced). The next
     * prompt carries what comes after it (missedPrompt), so it moves only past what reached the CLI:
     * - a turn's prompt, once the CLI has it: as the CLI says its session id (runBackendTurn's SessionHost), and at
     *   the turn's end (endBackendTurn), whether it then answered, errored or was stopped (a live Claude Code turn Esc
     *   stopped after Claude Code took its prompt ends only once its session id is said, #424);
     * - not a prompt the CLI refused before taking it, or that was stopped before it went (BackendResult.refused, #407:
     *   a process that didn't start, Codex not signed in, a turn Codex answered no to, Esc while a process was still
     *   starting, Esc on a live prompt Claude Code then dropped from its queue, #424): back where it was
     *   (refusedBackendTurn), whatever the turn's end (error, stop, hook). A CLI that took the prompt and then failed
     *   (Claude Code signed out or at its limit, Codex at its limit) has it in its transcript, and sends it again on
     *   resume: sending it again here would double it;
     * - never by the CLI's own compaction (compactBackend, #406): it was sent nothing of this session's;
     * - an adopted turn's (one the CLI started by itself) moves past what it was never sent, kept apart (unsent).
     */

    /** The backend session has now seen everything up to here (minus `pending` messages it hasn't been sent yet). */
    private syncBackend(provider: string, pending = 0) {
        const b = this.host.session.backends.get(provider);
        // Until the native fork answers with its own id, the shared source has seen no new messages.
        if (b && !b.fork) this.host.session.setBackendSession(provider, b.id, this.host.session.messageCount - pending);
    }

    /**
     * The CLI refused the prompt before taking it (BackendResult.refused): nothing of it is in its session. Its place
     * goes back to where it was before the call (`before`; none: a session that never had any of it), keeping the id
     * it said (a thread it made or forked for the turn), so the next prompt carries everything this one did.
     */
    private refusedBackendTurn(provider: string, before: number | undefined) {
        const now = this.host.session.backends.get(provider);
        if (now && now.synced !== (before ?? 0)) this.host.session.setBackendSession(provider, now.id, before ?? 0);
    }

    /** `delivered`: the CLI had the turn's prompt, so its place moves past it (not one it refused: refusedBackendTurn). */
    private endBackendTurn(provider: string, reason: TurnEndReason, delivered = true): TurnEndReason {
        if (delivered) this.syncBackend(provider);
        if (!this.host.subagents.reportsBack) this.host.subagents.deliverTasks();
        const running = this.host.subagents.delegations?.running().length ?? 0;
        if (running) {
            const name = getProvider(provider)?.name ?? provider;
            const then = this.host.oneShot ? `${running === 1 ? "It stops" : "They stop"} with this run.` : this.host.subagents.whenTasksEnd(running, name);
            this.host.emit({ type: "notice", level: "info", message: `${running} delegated task${running === 1 ? " is" : "s are"} still running. ${then}` });
        }
        this.host.emit({ type: "turn_end", reason });
        return reason;
    }

    async compactBackend(backend: AgentBackendClient, opts: { auto: boolean; signal: AbortSignal; instructions?: string; idle?: boolean }): Promise<boolean> {
        const provider = this.host.model.provider;
        if (agentCli(provider)?.caps.compact === "none") throw new Error(`/compact isn't supported for ${getProvider(provider)?.name ?? provider}: it keeps its own context.`);
        const place = this.backendPlace(provider);
        const resume = this.backendResume(provider, place);
        if (!resume) return false;
        // Claude Code runs PreCompact and PostCompact hooks itself (they're registered with it); Codex can't.
        const ownHooks = baseCli(provider) === "codex";
        if (ownHooks && !(await this.host.context.preCompact(opts))) return false;
        this.host.emit({ type: "compact_start", auto: opts.auto, ...(opts.idle ? { idle: true } : {}) });
        const hostAccount = this.host.session.accountId(provider);
        const session: SessionHost = {
            ...this.backendHooks(opts.signal),
            mode: () => this.host.o.mode.get(),
            permission: async () => ({ allow: false, message: "Not during compaction.", stop: true }),
            askQuestions: async () => undefined,
            approvePlan: async () => ({ approved: false }),
            setMode: () => {},
            usage: (u, o) => this.stream.usage(u, o),
            // Its compaction moves its id (the same, a new one, a fork's), never its place (#406): it was sent nothing
            // of this session's, so what it missed (other models' turns, Cavvy's notes) goes with its next ordinary
            // prompt, once and whole. Not into the compaction: Codex's (thread/compact/start) takes no input, and
            // Claude Code's /compact only instructions for its summary, which would keep a summary of them at best.
            sessionId: (id, canFork) => this.host.session.setBackendSession(provider, id, this.host.session.backends.get(provider)?.synced ?? resume.synced, place, undefined, canFork),
            limits: (limits, partial, full) => this.host.emit({ type: "limits", limits, partial, ...(full ? { full } : {}) }),
            emitSession: (e) => this.host.sessionEvent(e, hostAccount),
        };
        const sink: TurnSink = {
            emit: (e) => {
                // The CLI saying it compacted: this compaction's own rule (compact_end) says so.
                if (e.type === "notice" && e.data?.compacted) return;
                // Its commands too: listed as it reopened, they'd not be listed again.
                if (e.type === "notice" || e.type === "retry" || e.type === "limits" || e.type === "cli_commands") this.host.emit(e);
            },
            drainQueued: () => [],
        };
        this.used.add(backend);
        await loadAgentSecrets(this.host.model.provider);
        const r = await backend.compact({ ...this.host.backendTurn(opts.signal, session, sink), resumeId: resume.id, forkSession: resume.fork, instructions: opts.instructions });
        this.host.noteStop(Boolean(r.unanswered));
        if (r.reason === "aborted") throw new ProviderError("aborted");
        if (r.reason === "error") throw new Error(r.error ?? "Compaction failed");
        this.host.context.emptied();
        this.host.emit({ type: "compact_end", summary: "", ...(opts.idle ? { idle: true } : {}) });
        if (ownHooks && !this.host.o.isSubagent) void this.host.hooks.run("PostCompact", { trigger: opts.auto ? "auto" : "manual", compact_summary: "" });
        // Claude Code runs SessionStart (compact) itself (backendOwnedHooks); Cavvy runs it for Codex, and the memory files' InstructionsLoaded on both.
        if (!this.host.o.isSubagent) void (baseCli(provider) === "claude-code" ? instructionsLoadedHooks(this.host.o.settings(), this.host.session, "compact", this.host.state.cwd, (msg, level = "warn") => this.host.emit({ type: "notice", level, message: msg }), this.host.hooks.services()) : this.host.context.compacted());
        return true;
    }
}

/** For a backend whose last turn was stopped without its knowing (Cavvy was closed or died while it worked). */
export const BACKEND_CUT_OFF = "Your last turn in this session was cut off: Cavvy stopped while you were working (it was closed, or it crashed), so that turn may not have finished what it set out to do.";
