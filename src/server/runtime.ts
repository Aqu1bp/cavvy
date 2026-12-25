// One live session in the GUI server: the agent, its tools and permissions,
// and the session's timeline, kept up to date from the agent's events and
// sent to every GUI window that has the session open. The terminal app does
// the same work in ui/app.ts; this is its counterpart without a terminal.

import { existsSync } from "fs";
import { basename } from "path";
import { TurnStream } from "./turn-stream";
import { Sending } from "./sending";
import { SignInOffer } from "../agent/sign-in-offer";
import { SteeredMessages } from "./steered-messages";
import { SessionModel } from "./session-model";
import { SessionGit } from "./session-git";
import { Transcript } from "./transcript";
import { RunningTurn } from "./running-turn";
import { SessionRewind } from "./session-rewind";
import { agentHelpers, builtinTools, searchesNatively } from "../agent/agent-setup";
import { AgentRuns } from "./agent-runs";
import { NO_MODEL, SessionGoal } from "./session-goal";
import { OpSender } from "./op-sender";
import { SessionPlans } from "./session-plans";
import { SessionSuggestions } from "./session-suggestions";
import { reviewGist, SessionTitles } from "./session-titles";
import { TurnRecords } from "./turn-records";
import type { Wire } from "../util/wire";
import { NO_SCHEDULES, SessionSchedules, type ScheduleAction } from "../agent/schedule-host";
import { CRON_TOOLS, jobLine } from "../agent/schedule-tools";
import { THEME_TOOLS } from "../themes/tools";
import type { ThemeEntry } from "../themes/format";
import type { ThemeReplaced, AgentRun, EffortLevel, Interaction, InteractionResponse, SessionOp, SessionState, SessionStatus, ToolCategoryId, Turn, TurnStatus, NoticeData } from "./protocol";
import { SESSION_TOOLS } from "../tools/session-tools";
import { SUGGEST_TOOLS } from "../tools/suggest-tools";
import { NOTE_TOOLS } from "../tools/suggestion-note-tools";
import { shownSuggestions } from "../agent/suggestions";
import { appPeers } from "./session-peers";
import type { ScheduledJob } from "../agent/schedule";
import { BrowserSession } from "../browser/session";
import { SimulatorSession } from "../simulator/session";
import { formatWakes, stopWatchers, wakeDisplay, WakeQueue, wakesFrom, WatcherMap, type Wake } from "../agent/wakes";
import { turnDuration } from "../util/duration";
import { Agent, type TurnEndReason } from "../agent/agent";
import { digestToolState, latestCheckpointOf } from "../agent/history-digest";
import { FileHistory, resetToolState, resetToolStateTo } from "../agent/checkpoints";
import { sideChatReminder, type SideChatOrigin } from "../agent/side-chat";
import { fireHooks, type HookEvent } from "../agent/hooks";
import { backgroundWork, GoalController, limitedCodexGoal, parseGoalCommand } from "../agent/goal";
import { sessionHookServices, sessionStartHooks } from "../agent/session-hooks";
import { Session } from "../agent/session";
import { type TurnNotice } from "../agent/session-lines";
import { firstSystemPrompt } from "../agent/system-prompt";
import { INIT_PROMPT, reviewPrompt } from "../agent/command-prompts";
import { asWords, expandCommand, pluginCommandFor, slashCommand } from "../agent/custom-commands";
import { addPermissionRule, loadScopeChecked, notifyAfterMs, updateSettings, worktreeSettings, isEffort, type Effort, type Settings } from "../config/settings";
import { modeAllowed, PERMISSION_MODES, type PermissionMode } from "../permissions/modes";
import { onServer } from "../config/role";
import { getServer } from "../servers/store";
import { signInRecipes } from "../agent/sign-in-recipes";
import type { SignInRequest } from "../agent/sign-ins";
import { Interactions } from "./interactions";
import { SERVER_TOOLS } from "../tools/server-tools";
import { PermissionChecker } from "../permissions/checker";
import { OneShot } from "../agent/one-shot";
import { promptParts } from "../agent/prompt-parts";
import { WakeTurns } from "../agent/wake-turns";
import { AutoClassifier } from "../permissions/classifier";
import { BUILTIN_TOOLS, offered } from "../tools/index";
import { skillTool } from "../tools/skill-tool";
import { formatSkill } from "../agent/skills";
import { cliRunsSkill } from "../backends/native-skills";
import { loadsPluginsNatively, onlyPluginHooks, runsPluginCommand, sessionHookSettings, withoutPluginHooks } from "../plugins/native";
import { childEnv, runShell } from "../tools/bash";
import { Background } from "./background";
import type { Tool, ToolState } from "../tools/types";
import { isAgentBackend, type BackendWake } from "../backends/types";
import { WholeTurnsOnly } from "../backends/one-off";
import { SessionBackground } from "../agent/background";
import { getProvider, providerLabel } from "../providers/registry";
import { agentCli, baseCli, steersMidTurn, type AttachmentKind } from "../backends/defs";
import { sessionCompactAt } from "../backends/compact-at";
import { removedAccountNote } from "../providers/accounts";
import { readsPdf } from "../providers/files";
import { modelRef, parseModelRef, type AttachedPart, type ImagePart, type ModelInfo, type ProviderClient, type ToolCallPart, type UserContent } from "../providers/types";
import type { McpAsker } from "../mcp/elicitation";
import { noRoom } from "../util/files";
import { gitBranch } from "../util/git";
import { pathSettling } from "../util/env";
import { redact, lineRedactor } from "../util/redact";
import { trustedByUser } from "../config/trust";
import { attachedPrompt } from "./attachments";
import { followUpDefault, type FollowUp } from "../agent/queue-store";
import { MessageQueue, type Queued } from "./message-queue";
import { RpcError } from "../util/rpc-error";
import { branchName } from "../git/generate";
import { leftAsLogged, liveNotice, noticeBlock, UiLog, type ToolMeta } from "./history";
import { TurnSnapshots } from "../agent/turn-snapshots";
import { WorktreeClaims } from "./worktree-claims";
import { IdleCompactTimer } from "../agent/idle-compact";
import { findTurn, type SessionView } from "./timeline";
import type { Engine } from "./engine";
import type { Workspace } from "./workspace";
import { SecretStore } from "../agent/secrets";
import { SESSION_VAR } from "../util/session-processes";
import { MAX_RESTART_RESUMES } from "./working";

export { agentsFor, omitThinking, foldWork, slimEdits, listedAgent, turnStoring, turnBuilding, findKeeping, storedFirst } from "./transcript";
export { cleanTitle, modelTitle, conversationGist, reviewGist, titleWorthy, promptTitle } from "./session-titles";
export { suggestionAfter } from "./session-suggestions";

/** What a session is told when it carries on after Cavvy restarted under it, and what its turn is called. */
const RESTART_PROMPT = "Cavvy restarted while you were working, which cut your last turn off. A tool call that shows as declined at that moment was dropped by the restart, not refused by the user: make it again if you still need it. Continue where you left off.";
const RESTART_LABEL = "Continued after a restart";

const ALL_KINDS: readonly AttachmentKind[] = ["image", "text", "pdf"];
const KIND_NAMES: Record<AttachmentKind, string> = { image: "images", text: "text files", pdf: "PDFs" };

/**
 * Why a message can't join the running turn (it runs once the turn ends), or undefined when it can, read as
 * dispatch reads it: a command or `!command` gets a turn of its own, and so does one carrying an attachment of a
 * kind what runs the turn can't take mid-turn (`kinds`, CliCapabilities.steersAttachments): the whole message.
 */
function waitsFor(q: Queued, kinds: readonly AttachmentKind[], who: string): string | undefined {
    const cant = [...new Set((q.attachments ?? []).map((a) => (a.type === "image" ? "image" : a.kind === "saved" ? "text" : a.kind)))].filter((k) => !kinds.includes(k));
    if (cant.length) return `${who} can't take ${cant.map((k) => KIND_NAMES[k]).join(" or ")} in a running turn: this runs once it ends.`;
    if (q.literal) return undefined;
    const t = q.text.trim();
    return t.startsWith("!") || (t.startsWith("/") && !t.startsWith("//")) ? "Commands can't join a running turn: they run after it." : undefined;
}

/** The slash commands the server runs itself (the GUI runs the others). */
const SERVER_COMMANDS = new Set(["compact", "init", "review", "loop", "schedules", "goal", "trust", "btw"]);


/** How long closing waits for a turn to stop on its own before noting the interrupt for it (changeable for tests). */
export const closeTiming = { turnMs: 3000 };

/** What a session made in a worktree of its own is told, with every model: the worktree starts on no branch. */
export const OWN_WORKTREE_NOTE = "This session works in a git worktree made for it, which starts on no branch (a detached HEAD). Before your first commit, create a branch named for what the change does (`git switch -c <name>`), not after the worktree's folder (named from the first message), following the repository's conventions for branch names if it has any.";
/** And the branch the user picked for it to start from: a pull request goes to that one, say, not the main branch. */
const ownWorktreeNote = (startedOn?: string) => (startedOn ? `${OWN_WORKTREE_NOTE} The user chose \`${startedOn}\` as the branch it starts from.` : OWN_WORKTREE_NOTE);

export class Runtime {
    readonly models = new SessionModel(this);
    readonly sending = new Sending(this);
    readonly steered = new SteeredMessages(this);
    readonly wakeTurns = new WakeTurns({
        agent: () => this.agent,
        wakes: () => this.toolState.wakes,
        over: () => this.closed,
        busy: () => this.busy,
        yieldCompaction: () => (this.idleCompacting ? this.yieldIdleCompaction() : undefined),
        // Messages held back (after a stop or a restart) don't hold up a CLI's own turn: it's running already, whatever the user sends next.
        queued: (adopting) => (adopting ? Boolean(this.sending.nextQueued()) : this.queue.items.length > 0),
        needsAccount: () => Boolean(this.models.needsAccount()),
        settling: () => Boolean(this.models.switching || this.git.pending || !this.agent || this.goals.goalPending()),
        resuming: () => this.schedules.resuming,
        letsGoOf: (provider) => this.models.accountChange.letsGoOf(provider),
        adopt: (adopt, label) => this.wakeTurn(label, { display: label, adopt }),
        start: (wakes) => {
            // Messages from one other session: shown as it wrote them, as from it; keys redacted, as a message that joins a turn is.
            const sender = wakesFrom(wakes);
            const from = sender && { id: sender.id, title: redact(sender.title) };
            this.wakeTurn(formatWakes(wakes), { display: from ? redact(wakes.map((w) => w.message ?? w.label).join("\n\n")) : wakeDisplay(wakes), wakes, ...(from ? { from } : {}) });
        },
    });
    readonly oneShot = new OneShot({
        model: () => this.model,
        client: () => this.client,
        session: () => this.session,
        listings: () => this.engine.listings,
        settings: () => this.settings(),
        used: () => this.setState({ cost: this.session.cost, costUnknown: this.session.costUnknown, ...this.records.tokenTotals() }),
    });
    private readonly signInOffer = new SignInOffer({
        ask: (req, then, how) => this.interactions.askSignIn(req, then, how),
        own: () => this.settings().signIns,
        wakes: () => this.toolState.wakes,
        notice: (message, level) => this.notice(message, level),
        closed: () => this.closed,
    });
    readonly stream = new TurnStream(this);
    readonly session: Session;
    /** The session's /goal (src/agent/goal.ts). */
    readonly goal: GoalController;
    readonly git: SessionGit;
    readonly transcript: Transcript;
    readonly rewinds: SessionRewind;
    readonly runs: AgentRuns;
    readonly goals: SessionGoal;
    readonly suggestions: SessionSuggestions;
    readonly titles: SessionTitles;
    readonly records: TurnRecords;
    readonly toolState: ToolState;

    /** The session's tabs in the project's browser. */
    get browser(): BrowserSession {
        return this.toolState.browser!;
    }

    /** The session's simulator. */
    get simulator(): SimulatorSession {
        return this.toolState.simulator!;
    }
    readonly checker: PermissionChecker;
    readonly classifier: AutoClassifier;
    /** The reviewModel the reviewer's verdicts came from. */
    private reviewer: string | undefined;
    agent?: Agent;
    get model(): ModelInfo | undefined {
        return this.models.model;
    }
    get client(): ProviderClient | undefined {
        return this.models.asks;
    }
    mode: PermissionMode;
    /** The mode it was in before it last entered plan mode (unknown when it started in plan mode). */
    modeBeforePlan?: PermissionMode;
    effort?: Effort;
    busy = false;
    lastActive = Date.now();
    /** Ready once a model has been chosen (or none could be). */
    ready: Promise<void>;

    view: SessionView;
    readonly outgoing = new OpSender({
        shown: () => this.engine.sessionShown(this.id),
        closed: () => this.closed,
        // Into the log as it's shown (while it's being closed too, until the log is let go of).
        beforeSend: () => this.records.syncSteps(),
        send: (seq, ops) => this.engine.sendOps(this.id, seq, ops),
    });
    abort?: AbortController;
    readonly queue: MessageQueue;
    /** Compacts a long conversation left idle before its prompt cache expires (src/agent/idle-compact.ts). */
    readonly idleCompact = new IdleCompactTimer({
        plan: (now) => this.agent?.context.idleCompactPlan(now) ?? null,
        // Not on a CLI account that was removed (#410): nothing runs there.
        ready: () => this.idle && !this.closed && !this.drafting.size && !this.queue.items.length && !this.models.needsAccount(),
        run: () => void this.compact(undefined, { idle: true }).catch((e) => this.engine.failed(`session ${this.id}: idle compaction: ${(e as Error).message}`, e)),
    });
    /** The compaction running is an idle one: a message sent meanwhile cancels it and runs. */
    idleCompacting = false;
    /** Settles when the idle compaction running has ended. */
    private idleDone?: Promise<void>;
    /** Windows with a message being written here: the user is back, so it doesn't compact while idle. */
    private drafting = new Set<object>();

    /** A window has an unsent message in this session's input box, or no longer has one. */
    setDrafting(window: object, present: boolean) {
        if (present) return void this.drafting.add(window);
        if (!this.drafting.delete(window) || this.drafting.size) return;
        // Cleared (or the window went away) without sending: compact as planned, if it's still in time.
        if (this.idle && !this.closed) this.idleCompact.arm();
    }

    /** The user is back (a rewind, a switch, a commit): an idle compaction stops, and what they asked for goes ahead. */
    /** An idle compaction is running: what the user does next takes over from it. */
    get compactingWhileIdle(): boolean {
        return this.idleCompacting;
    }
    async yieldIdleCompaction() {
        if (!this.idleCompacting) return;
        this.abort?.abort();
        await this.idleDone;
    }
    private readonly interactions = this.makeInteractions();
    readonly plans = new SessionPlans({
        session: () => this.session,
        pendingPlan: (id) => this.interactions.pendingPlan(id),
        setState: (patch) => this.setState(patch),
    });
    ui: UiLog;
    readonly claims: WorktreeClaims;
    readonly background: Background;
    /** Being closed: it starts nothing more and sends nothing more (the session may be open again by then). */
    closed = false;
    /** /loop, cron jobs and the resume after a usage limit (src/agent/schedule.ts). */
    readonly schedules: SessionSchedules;
    /** The next turn is a schedule's ("every 10m"), not the user's. */
    private scheduledLabel?: string;
    /** The scheduled prompt starting is the resume after a usage limit (it picks a paused goal up again). */
    private scheduledResume = false;

    // What the current turn is building
    readonly running = new RunningTurn();
    get turnId(): string | undefined {
        return this.running.id;
    }
    private turnStartedAt = 0;
    /** Settles when the running turn has ended (and written how). */
    private turnDone?: Promise<void>;
    /** The mode it was left in, when that isn't the one it reopened in (Bypass, not taken up again): the model is told. */
    private leftIn?: PermissionMode;
    /** Opened from disk in the mode it was left in, and its model not told so yet. */
    private opened = false;

    constructor(
        readonly engine: Engine,
        readonly ws: Workspace,
        session: Session,
        opts: { mode?: PermissionMode; resumed: boolean; guestOf?: string; side?: SideChatOrigin },
    ) {
        this.session = session;
        this.queue = new MessageQueue({
            session,
            provider: () => this.model?.provider,
            waits: (q) => this.waits(q),
            setState: (patch) => this.setState(patch),
            warn: (warning) => this.notice(warning, "warn"),
        });
        this.side = opts.side;
        // Saving stopped working (a full disk): said once, and once more when it works again (what waited is saved then).
        session.onSaving = (error) => queueMicrotask(() => {
            if (!error) return this.notice("Saved again.", "info");
            const code = (error as NodeJS.ErrnoException).code;
            const why = noRoom(error) ?? (code === "EACCES" || code === "EPERM" ? "its file can't be written" : redact(error.message).slice(0, 200));
            this.notice(`This session can't be saved: ${why}.`, "warn");
        });
        // Opened from disk: last active when it last worked, not now. Opening it isn't work: it keeps its place in the sidebar.
        if (opts.resumed) this.lastActive = session.workedAt ?? session.writtenAt ?? this.lastActive;
        // Capture new-session defaults so changing Home settings cannot change an open chat’s speed.
        // A chat from before speeds were saved keeps it in memory: opening one doesn't write to it.
        if (session.fastMode === undefined) {
            if (opts.resumed) session.fastMode = Boolean(ws.settings.fastMode);
            else session.setFastMode(Boolean(ws.settings.fastMode));
        }
        this.transcript = this.makeTranscript(opts.resumed);
        this.ui = this.transcript.ui;
        this.records = this.makeRecords();
        // A reopened session keeps the mode it was left in and the effort chosen for it. Bypass only while it's still
        // turned on, and not where a terminal has gone on with the session since: it may have been left in another there.
        const left = opts.resumed && this.ui.state.mode && PERMISSION_MODES.includes(this.ui.state.mode) ? this.ui.state.mode : undefined;
        const kept = left === "bypassPermissions" && !(this.bypassAllowed() && leftAsLogged(this.ui, session.segments - 1, session)) ? undefined : left;
        this.mode = kept ?? opts.mode ?? ws.settings.permissions?.defaultMode ?? (onServer() ? "bypassPermissions" : "default");
        // Asked only for Bypass: it reads the user's settings.
        if (this.mode === "bypassPermissions") this.mode = modeAllowed(this.mode, this.bypassAllowed());
        if (left && left !== this.mode) {
            this.leftIn = left;
            // From now on it was left in this one: Bypass, turned on again later, doesn't come back.
            if (this.ui.state.at !== "") this.ui.write({ t: "state", ...this.ui.state, at: "" });
        } else if (left) this.opened = true;
        const effort = opts.resumed ? this.ui.state.effort : undefined;
        if (isEffort(effort)) this.effort = effort;
        // Secrets live as long as the session is loaded: unloading it (closed, or idle with no window on it) drops them.
        this.toolState = { cwd: ws.cwd, projectRoot: ws.cwd, session: session.meta.id, fileState: new Map(), todos: [], shells: new Map(), secrets: new SecretStore(), wakes: new WakeQueue({ memory: engine.wakeMemory(session.meta.id) }), watchers: new WatcherMap(), background: new SessionBackground(session) };
        this.claims = new WorktreeClaims({
            session, cwd: ws.cwd, absent: ws.absent,
            state: () => this.view?.state,
            setState: (patch) => this.setState(patch),
            snapshots: () => this.turnSnapshots(),
            earlierBuilt: () => this.transcript.building,
            toolEndedAt: (id) => this.ui.tools.get(id)?.at,
            visitCalls: (covers, earliest, take) => this.transcript.visitCalls(covers, earliest, take),
            turns: () => this.view.turns,
            agents: () => this.view.agents,
            related: (id) => id === this.side?.of || this.engine.sideChatOf(id, this.id),
            sessionHere: (id, folder) => this.engine.sessionHere(id, folder),
            claimed: () => this.engine.worktreeClaimed(this),
        });
        this.git = this.makeGit();
        this.rewinds = this.makeRewind();
        this.titles = this.makeTitles();
        this.suggestions = this.makeSuggestions();
        this.runs = this.makeAgentRuns();
        this.placeAgent(parseModelRef(session.model ?? "")?.provider);
        this.background = new Background({
            id: this.id,
            tools: this.toolState,
            agent: () => this.agent,
            closed: () => this.closed,
            liveSessions: () => this.settings().agentCli?.liveSessions !== false,
            state: () => this.view.state,
            setState: (patch) => this.setState(patch),
            workChanged: () => this.engine.workChanged(this),
            notify: (task) => this.engine.notifyBackground(this, task),
            notice: (message, level) => this.notice(message, level),
            endAgentsGone: (tasks) => this.runs.endAgentsGone(tasks),
        });
        this.setupTools(opts.guestOf);
        this.schedules = new SessionSchedules({
            session: () => this.session,
            settings: () => this.settings(),
            idle: () => this.schedulable(),
            identity: () => this.models.limitIdentity(),
            run: (prompt, job, label) => this.runScheduled(prompt, job, label),
            notice: (text, level) => this.notice(text, level),
            resumeShown: true,
            limitLeft: () => this.toolState.wakes?.poke(),
            changed: () => {
                if (this.view) this.setState({ schedules: this.schedules.scheduler.info() });
                this.engine.sessionChanged(this);
            },
        });
        this.toolState.scheduler = this.schedules.scheduler;
        (this.toolState.watchers as WatcherMap).onChange = () => {
            if (!this.closed) this.setState({ watches: (this.toolState.watchers as WatcherMap).info() });
        };
        this.toolState.wakes!.onReady(() => this.wakeTurns.wake());
        // The user's other sessions, for its agent to list, read, send to and start.
        this.toolState.peers = appPeers(engine.peerHost(), this, () => engine.peers.farPeers());
        // Tasks its agent comes across, as cards the user starts or dismisses. Not a side chat's: it's a question beside
        // its session, closed with its tab, and has no row to count them on.
        if (!this.side) this.toolState.suggest = { suggest: (s, id) => this.suggestions.suggest(s, id) };
        this.toolState.notes = engine.tasks.notesHost(this);
        this.checker = new PermissionChecker(() => this.settings(), ws.cwd);
        this.classifier = new AutoClassifier(undefined);
        this.reviewer = ws.settings.reviewModel;
        if (opts.resumed) {
            const digest = session.historyDigest;
            if (digest) resetToolStateTo(this.toolState, digestToolState(digest));
            else resetToolState(this.toolState, session.messages);
        }

        this.view = this.transcript.open();
        if (opts.resumed) this.queue.restore(this.view.state);
        this.goals = this.makeGoals(opts.resumed);
        this.goal = this.goals.goal;
        // The model's found on PATH, and what waits for this (a first turn, saved schedules) works with what's on it.
        this.ready = this.models.track(pathSettling ? pathSettling.then(() => (this.closed ? undefined : this.models.initModel())) : this.models.initModel());
        // Its folder is gone: it's only read.
        if (ws.absent) return;
        // Saved schedules come back once there's a model to run them with.
        void this.ready.then(() => !this.closed && this.schedules.restore(), () => undefined);
        this.startHooks(opts.resumed);
    }

    private startHooks(resumed: boolean) {
        const { session } = this;
        const warn = (msg: string, level: "info" | "warn" = "warn") => this.notice(msg, level);
        const services = sessionHookServices({ session: () => this.session, warn, complete: (s, p, sig) => this.oneShot.complete(s, p, sig), mcpTools: () => this.ws.mcp.tools() });
        // The plugins' own wait for the model: on Claude Code, it runs them itself.
        const source = resumed ? "resume" : "startup";
        void sessionStartHooks(withoutPluginHooks(this.settings()), session, source, this.toolState.cwd, warn, services);
        void this.ready.then(() => {
            if (this.closed || loadsPluginsNatively(this.agent?.model.provider)) return;
            const plugins = onlyPluginHooks(this.settings());
            if (!plugins.hooks?.SessionStart?.length && !plugins.hooks?.InstructionsLoaded?.length) return;
            // The first prompt waits for these too.
            void sessionStartHooks(plugins, session, source, this.toolState.cwd, warn, services);
        }, () => undefined);
    }

    private makeAgentRuns() {
        return new AgentRuns({
            agents: () => this.view.agents,
            agent: () => this.agent,
            model: () => this.model && modelRef(this.model),
            turnId: () => this.turnId,
            toolTurn: (id) => this.stream.turnOf(id),
            blockIn: (turnId, id) => this.stream.blockIn(turnId, id),
            op: (o) => this.op(o),
            newId: () => this.transcript.newId(),
            jobOf: (call) => this.background.jobOf(call),
            noteShell: (call, summary) => this.background.noteShell(call, summary),
            noteMade: (call, result, duration, block) => this.claims.noteMade(call, result, duration, block),
            keepToolImages: (images) => this.transcript.keepToolImages(images),
            stoppedByUser: (ids) => this.toolState.background?.stoppedByUser(ids),
            backendTurn: (id) => this.records.backendTurn(id),
            liveOnly: (id) => this.transcript.liveNotice(id),
            syncAgent: (id, all) => this.records.syncAgent(id, all),
            forgetBlocks: (id) => this.records.forgetBlocks(id),
            syncTurn: (id, all) => this.records.syncTurn(id, all),
        });
    }

    private makeGit() {
        return new SessionGit({
            session: this.session,
            cwd: this.ws.cwd,
            trusted: () => this.ws.trusted,
            settled: () => this.settled(false),
            restoring: () => this.rewinds.busy,
            claims: this.claims,
            turnSnapshots: () => this.turnSnapshots(),
            yieldIdleCompaction: () => this.yieldIdleCompaction(),
            branchMoved: (cwd) => this.engine.branchMoved(cwd),
            prEnded: () => this.engine.flags.prEnded(this),
            hasModel: () => Boolean(this.model && this.client),
            settings: () => this.settings(),
            ready: () => this.ready,
            closed: () => this.closed,
            smallTarget: () => this.oneShot.smallTarget(),
            complete: (system, prompt, signal, opts) => this.oneShot.complete(system, prompt, signal, opts),
            oneOffRefused: (e, target, what) => this.oneOffRefused(e, target, what),
            failed: (message, error) => this.engine.failed(message, error),
        });
    }

    private makeRewind() {
        return new SessionRewind({
            session: this.session,
            cwd: this.ws.cwd,
            trusted: () => this.ws.trusted,
            turns: () => this.view.turns,
            runStart: () => this.running.from,
            busy: () => this.busy,
            mode: () => this.mode,
            agent: () => this.agent,
            toolState: this.toolState,
            refresh: () => this.claims.refresh(),
            clearCache: () => this.classifier.clearCache(),
            newId: () => this.transcript.newId(),
            recordState: () => this.records.recordState(),
            checkCommitting: () => this.git.checkCommitting(),
            filesChanged: () => this.filesChanged(),
            contextRewound: () => this.records.contextRewound(),
            setState: (patch) => this.setState(patch),
            rebuild: () => this.transcript.rebuild(),
            flush: () => this.flush(),
            suggestionsKept: () => this.engine.tasks.suggestionsKept(this),
            sessionChanged: (force) => this.engine.sessionChanged(this, force),
        });
    }

    private makeTitles() {
        return new SessionTitles({
            session: this.session,
            hasClient: () => Boolean(this.client),
            title: (key, prompt, ask) => this.engine.titles.title(key, prompt, ask),
            log: (message) => this.engine.log(message),
            setState: (patch) => this.setState(patch),
            suggestionsKept: () => this.engine.tasks.suggestionsKept(this),
            sessionChanged: () => this.engine.sessionChanged(this),
            ready: () => this.ready,
            closed: () => this.closed,
            smallTarget: () => this.oneShot.smallTarget(),
            complete: (system, prompt, signal, opts) => this.oneShot.complete(system, prompt, signal, opts),
            oneOffRefused: (e, target, what) => this.oneOffRefused(e, target, what),
            failed: (message, error) => this.engine.failed(message, error),
        });
    }

    private makeSuggestions() {
        return new SessionSuggestions({
            session: this.session,
            guest: () => this.guestOf !== undefined,
            enabled: () => this.settings().suggestTasks !== false,
            offered: () => Boolean(this.toolState.suggest),
            agent: () => this.agent,
            turnId: () => this.turnId,
            suggestedIn: () => this.engine.tasks.suggestedIn(this.ws.cwd),
            setState: (patch) => this.setState(patch),
            suggestionsKept: () => this.engine.tasks.suggestionsKept(this),
            sessionChanged: () => this.engine.sessionChanged(this),
        });
    }

    private makeRecords() {
        return new TurnRecords({
            session: this.session,
            ui: this.ui,
            view: () => this.view,
            segment: () => this.transcript.currentSegment,
            mode: () => this.mode,
            effort: () => this.effort,
            estimatedContext: () => this.agent?.context.estimatedContext(),
            streaming: (id) => id === this.stream.openText || id === this.stream.openThinking,
            agentText: (id) => this.runs.openText(id),
        });
    }

    /** Puts a message back in the session's input box, in every window. `after`: after what's typed there, not before it. */
    draft(text: string, attachments: AttachedPart[], after = false) {
        this.engine.draft(this, text, attachments, after);
    }

    /** What the tasks and sessions a message names with @ are, for its model. */
    taggedTasks(text: string, steered?: boolean) {
        return this.engine.tasks.taggedTasks(this, text, steered);
    }

    /** Its row in the sidebar has changed. */
    changed() {
        this.engine.sessionChanged(this);
    }

    private makeGoals(resumed: boolean) {
        return new SessionGoal({
            session: this.session,
            queue: this.queue,
            agent: () => this.agent,
            model: () => this.model,
            smallModel: () => this.settings().smallModel,
            ready: () => this.ready,
            closed: () => this.closed,
            busy: () => this.busy,
            idle: () => !this.busy && !this.sending.nextQueued() && !this.models.switching && !this.git.busy && !this.closed,
            backgroundRunning: () => backgroundWork(this.agent?.delegatedTasks, this.toolState.shells),
            complete: (system, prompt, signal) => this.oneShot.complete(system, prompt, signal),
            notice: (text, level) => this.notice(text, level),
            alert: (kind, text) => this.engine.notify(this, kind, text),
            startTurn: (prompt, opts) => this.startTurn(prompt, opts),
            setState: (patch) => this.setState(patch),
            setStatus: (status) => this.setStatus(status),
            activity: (label) => this.activity(label),
            interrupt: (opts) => this.interrupt(opts),
            nextQueued: () => this.sending.nextQueued(),
        }, this.view.state, resumed);
    }

    private makeTranscript(resumed: boolean) {
        return new Transcript({
            session: this.session,
            cwd: this.ws.cwd,
            epoch: this.outgoing.epoch,
            batch: () => this.outgoing.batch,
            closed: () => this.closed,
            running: () => Boolean(this.abort),
            rewindShown: () => this.rewinds.shown,
            model: () => this.model && modelRef(this.model),
            pendingPrompt: () => this.running.prompt,
            initialState: () => this.initialState(),
            toolMeta: (call) => this.toolMeta(call),
            backendTurn: (id) => this.records.backendTurn(id),
            noteBackend: (id) => this.records.noteBackend(id),
            op: (o, sent) => this.op(o, sent),
            flush: () => this.flush(),
        }, resumed);
    }

    private setupTools(guestOf?: string) {
        const { engine, ws } = this;
        if (guestOf !== undefined) {
            this.lentTo = guestOf;
            this.toolState.forAnother = true;
        }
        // Its pages were on the user's Mac, which went away while it wasn't open here: its agent's next call is told (browser-tools.ts).
        if (engine.browsers.takeMacBrowserLost(this.id)) this.toolState.lentBrowserLost = "";
        // The browser exists from the start, so the window hears of the first page the agent opens (it makes no process until then).
        // For a guest session lending this Mac's browser to a server: no file: URLs, a profile of that server's own (its
        // entry here: a server removed and another added under its name starts with no cookies, one put back with Undo
        // keeps them), and all traffic proxied through the server's SOCKS5 forward.
        this.toolState.browser = new BrowserSession({
            root: ws.cwd,
            settings: () => this.settings(),
            refuse: (url, approved) => this.checker.urlRefusal(url, approved),
            far: engine.away,
            ...(guestOf !== undefined
                ? {
                      allowFile: false,
                      profile: lentProfile(guestOf),
                      proxy: engine.machines.serverProxy(guestOf),
                      onInUse: () => engine.lending.guestTouched(this),
                      pool: { idleMs: engine.lending.guestIdleMs },
                  }
                : {}),
        });
        this.toolState.browser.onChange(() => this.engine.browsers.sendBrowser(this.id, this.browser.state()));
        // So does the simulator, so the window hears when the agent starts or uses one (it starts nothing until then).
        this.toolState.simulator = new SimulatorSession({ settings: () => this.settings() });
        // On a server: tools it hasn't got and another of the user's machines lends it (its Mac's simulators). Kept for
        // as long as the session, so a call made after the Mac has left is told that, not that there are no simulators.
        if (engine.away) this.toolState.lends = { call: (tool, input, signal, decided) => engine.lending.borrow(this, tool, input, signal, decided) };
        this.toolState.simulator.onChange(() => this.engine.sendSimulator(this.id, this.simulator.state()));
        this.toolState.secrets!.onChange(() => this.setState({ secrets: this.toolState.secrets!.names() }));
        // The user's servers, for an agent to set one up or add one: from their own machine only (a server reaches no other machine of theirs).
        if (!engine.away) this.toolState.servers = engine.machines.serverSetup();
    }

    snapshot(last?: number, budget?: number, fold = false, upTo?: number) {
        return this.transcript.snapshot(last, budget, fold, upTo);
    }

    firstPrompt() {
        return this.transcript.firstPrompt();
    }

    liveTurn() {
        return this.transcript.liveTurn(this.busy ? this.turnId : undefined);
    }

    rename(title: string) {
        this.titles.rename(title);
    }

    get suggestedCount() {
        return this.suggestions.count;
    }

    get id(): string {
        return this.session.meta.id;
    }

    get status(): SessionState["status"] {
        return this.view.state.status;
    }

    /** Its sub-agents, as the GUI has them. */
    get agentRuns(): readonly AgentRun[] {
        return this.view.agents;
    }

    /** What it waits for the user to answer. */
    get asks(): Interaction[] {
        return this.view.state.interactions;
    }

    get waitingKind(): Interaction["kind"] | undefined {
        return this.status === "waiting" ? this.view.state.interactions[0]?.kind : undefined;
    }

    get sidebarTurnStartedAt(): number | undefined {
        // Between a goal's turns it's working too: since the check (or wait) began.
        if (!this.busy) return this.goals.showingRunning ? this.view.state.activity?.since : undefined;
        // Queued prompts can start a new visible turn within one agent.run().
        const turn = this.turnId ? findTurn(this.view, this.turnId) : undefined;
        return turn?.startedAt ?? this.view.state.activity?.since;
    }

    /** The last task's result, including an interrupted run after reopening. */
    get lastTurnStatus(): TurnStatus | undefined {
        return this.view.turns.at(-1)?.status;
    }

    get title(): string | undefined {
        return this.view.state.title;
    }

    /** A new branch's name from the session's title, as Suggest in the commit dialog makes one. */
    branchFromTitle(): string | undefined {
        return this.title ? branchName(this.title, worktreeSettings(this.settings()).branchPrefix) : undefined;
    }

    settings(): Settings {
        const s = this.ws.settings;
        return this.effort ? { ...s, effort: this.effort } : s;
    }

    bypassAllowed(): boolean {
        return this.engine.bypassAllowed(this.ws.cwd);
    }

    /** The model has heard from this session: a switch now is news to it. Before, it's where the session starts. */
    get conversationStarted(): boolean {
        return this.session.messageCount > 0 || Boolean(this.agent?.busy) || (this.agent?.delegatedTasks ?? []).some((t) => t.status === "running");
    }

    private initialState(): SessionState {
        this.claims.open();
        const branch = gitBranch(this.ws.cwd);
        return {
            id: this.id,
            cwd: this.ws.cwd,
            projectName: basename(this.session.meta.from ?? this.ws.cwd) || this.ws.cwd,
            ...(this.session.meta.from ? { from: this.session.meta.from } : {}),
            title: this.session.title,
            createdAt: this.session.meta.createdAt,
            persisted: existsSync(this.session.path),
            // Not said of a folder that is gone: that is what matters.
            trusted: this.ws.trusted || this.ws.absent,
            branch,
            ...(this.claims.workingIn ? { workingIn: this.claims.workingIn } : {}),
            mode: this.mode,
            accounts: { "claude-code": this.session.accountId("claude-code"), codex: this.session.accountId("codex") },
            bypassAllowed: this.bypassAllowed(),
            effort: this.settings().effort,
            fastMode: this.fastModeEnabled(),
            status: "idle",
            busy: false,
            contextTokens: this.records.lastContext(),
            cost: this.session.cost,
            costUnknown: this.session.costUnknown,
            ...this.records.tokenTotals(),
            todos: this.toolState.todos.map((t) => ({ ...t })),
            queued: [],
            queueIds: [],
            queuedAttached: [],
            interactions: [],
            mcp: this.ws.mcpStatus(),
            filesChanged: this.filesChanged(),
            shells: [],
            watches: [],
            backgroundTasks: this.toolState.background?.shown() ?? [],
            plan: this.plans.shown,
            planLinks: [...this.session.planLinks],
            suggestions: shownSuggestions(this.session.suggestions.values()),
            ...(this.session.meta.suggestedBy ? { suggestedBy: { ...this.session.meta.suggestedBy } } : {}),
            ...(this.session.meta.forkOf ? { forkOf: { id: this.session.meta.forkOf.id, title: this.session.meta.forkOf.title } } : {}),
            ...(this.side ? { sideOf: this.side.of } : {}),
            secrets: this.toolState.secrets?.names() ?? [],
            schedules: [],
        };
    }

    /** A scheduled prompt may start now: nothing running (an idle compaction gives way), waiting on the user, or being set up. */
    private schedulable(): boolean {
        // A goal between its turns (checking, retrying, waiting on background work) goes first: scheduled prompts wait for it.
        // Nor while the session's CLI account is gone (#410): they run once the user picks another.
        // A sign-in's card left up for the user isn't a turn waiting on them: as a wake does, a scheduled prompt runs beside it.
        const asking = this.interactions.asking;
        return !this.closed && (!this.busy || this.idleCompacting) && !asking && !this.models.switching && !this.git.busy && !this.queue.items.length && !this.goals.goalPending() && Boolean(this.agent) && !this.models.needsAccount();
    }

    private runScheduled(prompt: string, job: ScheduledJob, label: string): Promise<unknown> {
        const start = () => {
            this.scheduledLabel = label;
            this.scheduledResume = job.kind === "resume";
            // Codex stopped its goal at the limit: the resume makes it active again, for Codex to go on with.
            return this.dispatch(job.kind === "resume" && limitedCodexGoal(this.goals.native.current) ? "/goal resume" : prompt);
        };
        // An idle compaction stops: the prompt runs on the cache that's still warm, not alongside it.
        return (this.idleCompacting ? this.yieldIdleCompaction().then(start) : start())
            .catch((e) => this.notice(redact((e as Error).message), "error"))
            .finally(() => {
                this.scheduledLabel = undefined;
                this.scheduledResume = false;
            });
    }

    /** session.schedule: one of the composer's schedule buttons. */
    scheduleAction(scheduleId: string, action: ScheduleAction): boolean {
        return Boolean(this.schedules.act(scheduleId, action));
    }

    /**
     * Cavvy stopped while this session's turn was running, and has started again (Engine.resumeWorking, which knows
     * from the list it keeps: a turn the user had stopped, or that had ended, isn't on it): the session goes on from
     * where it was cut off, as it does after a usage limit resets. Like a scheduled prompt it waits for what's in its
     * way; if the user gets there first (a message, a question to answer), it's theirs.
     */
    resumeAfterRestart(tries = 0) {
        this.carryingOn = false;
        // The user's own turn, or a message of theirs about to run: its end takes the session off the list.
        if (this.closed || this.busy || this.sending.nextQueued()) return;
        // Messages held back since the restart don't hold it up: they wait for the user, as they would have.
        const model = Boolean(this.agent) && !this.models.needsAccount();
        const ready = model && !this.interactions.size && !this.models.switching && !this.git.busy && !this.goals.goalPending();
        if (!ready) {
            if (tries < 60) {
                this.carryingOn = true;
                setTimeout(() => this.resumeAfterRestart(tries + 1), 1000).unref?.();
                return;
            }
            // Left for the user, and off the list: or a restart days later would start it when it wasn't working.
            this.engine.turnRunning(this, false);
            return this.sayKept(`It didn't continue by itself after Cavvy restarted${model ? "" : ": its model isn't available"}. Send a message to go on.`, "warn");
        }
        this.scheduledLabel = RESTART_LABEL;
        this.scheduledResume = true;
        void this.dispatch(RESTART_PROMPT)
            .catch((e) => this.notice(redact((e as Error).message), "error"))
            .finally(() => {
                this.scheduledLabel = undefined;
                this.scheduledResume = false;
            });
    }

    /** It was cut off by a restart again and again: said, and left for the user. */
    notRestarted() {
        this.sayKept(`It didn't continue by itself: Cavvy restarted ${MAX_RESTART_RESUMES} times within an hour while it was working. Send a message to go on.`, "warn");
    }

    /**
     * A turn whose prompt went back to its composer, off the transcript (reopening the session would leave it out: its
     * prompt wasn't kept), and what it said (why it was refused) kept with the session, shown both now and after.
     */
    private withdrawTurn(turnId: string) {
        const t = this.view.turns.find((x) => x.id === turnId);
        if (!t) return;
        this.op({ op: "turn.remove", turnId });
        for (const b of t.blocks) if (b.t === "notice") this.sayKept(b.text, b.level);
        this.flush();
    }

    /** A notice that's kept with the session: still there after the next restart. */
    private sayKept(text: string, level: "info" | "warn" | "error") {
        this.session.recordNotice(level, text);
        this.notice(text, level);
    }

    /** Waiting to carry on after a restart (resumeAfterRestart): not to be closed meanwhile. */
    private carryingOn = false;

    /**
     * Picks up again by itself once the limit that stopped the last turn resets, as that turn's end would have had it
     * (the user called it off, or has it turned off). By the limit the session kept with its card, so it holds after a
     * restart; refused once a message has come since, on another account, or with no reset time.
     */
    resumeAfterLimit() {
        const n = this.session.notices.findLast((x) => x.level === "error" && x.limit);
        const l = n?.limit;
        if (!n || !l || this.session.messagesSince(n.index).some((m) => m.role === "user")) throw new RpcError("No turn is waiting on a usage limit", "invalid");
        if (this.model?.provider !== l.provider || this.session.accountId(l.provider) !== l.accountId) throw new RpcError("The session is on another account or model now", "invalid");
        if (l.resetsAt === undefined) throw new RpcError("When the limit resets isn't known: send a message once it has", "invalid");
        const why = this.schedules.resumeAfter(l.resetsAt);
        if (why) throw new RpcError(why, "invalid");
    }

    /** What a message steering the running turn can carry: anything for API models, what an agent CLI takes mid-turn. */
    private steerKinds(): readonly AttachmentKind[] {
        const provider = this.agent?.model.provider ?? this.model?.provider ?? "";
        return getProvider(provider)?.kind === "agent" ? (agentCli(provider)?.caps.steersAttachments ?? []) : ALL_KINDS;
    }

    /** Why this queued message can't join the running turn, or undefined when it can (see waitsFor). */
    waits(q: Queued): string | undefined {
        const provider = this.agent?.model.provider ?? this.model?.provider ?? "";
        const who = getProvider(provider)?.name ?? this.model?.name ?? "This model";
        // An agent CLI that takes nothing mid-turn: every message waits for the turn's end.
        if (!steersMidTurn(provider)) return `${who} can't take messages in a running turn: this runs once it ends.`;
        return waitsFor(q, this.steerKinds(), who);
    }

    /** Claude Code or Codex: an agent backend runs this session's turns. */
    backendModel(): boolean {
        return getProvider(this.model?.provider ?? "")?.kind === "agent";
    }

    filesChanged(): number {
        try {
            return new Set([...(FileHistory.for(this.session)?.originals().map((f) => f.path) ?? []), ...(TurnSnapshots.for(this.session, this.ws.cwd)?.changedPaths() ?? [])]).size;
        } catch {
            return 0;
        }
    }

    // -----------------------------------------------------------------------
    // Sending ops

    /** Its folder's first snapshot taken ahead of the first prompt (Agent.warmSnapshots), once its agent is there. */
    warmSnapshots() {
        void this.ready.then(() => this.agent?.warmSnapshots(), () => undefined);
    }

    /** `sent`: what the windows are sent of it, when it's not the same (a copy, not shared with the view). */
    op(o: SessionOp, sent?: SessionOp) {
        this.transcript.apply(o, sent);
        this.records.noteStep(o);
        this.outgoing.push(sent ?? o);
    }

    /** Where this session compacts on its own, in tokens of context (SessionState.compactAt). */
    private compactAt(): number | undefined {
        const m = this.model;
        if (!m) return undefined;
        return sessionCompactAt({ model: m, accountId: this.session.accountId(m.provider), project: () => this.cliProject(), served: this.models.servedModel, settings: this.settings() });
    }

    refreshCompactAt() {
        // Sent along as it differs (setState).
        if (this.view && this.compactAt() !== this.view.state.compactAt) this.setState({});
    }

    /** Where an agent CLI's turn runs and whether it reads that project's settings, as its turns do (Agent.backendTurn). */
    private cliProject(): { cwd: string; trusted: boolean } {
        const cwd = this.agent?.cliCwd ?? this.ws.cwd;
        const now = Date.now();
        // Trust is read from disk: again at most every few seconds, or as soon as the folder changes.
        const hit = this.cliProjectSeen;
        if (hit && hit.cwd === cwd && now - hit.at < 5_000) return hit;
        let trusted = false;
        try {
            trusted = this.agent?.cliProjectTrusted() ?? false;
        } catch {
            trusted = false;
        }
        this.cliProjectSeen = { cwd, trusted, at: now };
        return this.cliProjectSeen;
    }
    private cliProjectSeen?: { cwd: string; trusted: boolean; at: number };

    setState(patch: Partial<SessionState>) {
        // Where it compacts follows the model, its account, the model served, the folder and the settings, any of
        // which a patch may follow (a settings reload patches MCP state): checked with each, from cached reads.
        if (this.view && !("compactAt" in patch)) {
            const at = this.compactAt();
            if (at !== this.view?.state.compactAt) patch = { ...patch, compactAt: at };
        }
        this.op({ op: "state", patch });
    }

    /** What changed goes to the windows now. */
    flush() {
        this.outgoing.flush();
    }

    private setStatus(status: SessionState["status"]) {
        if (this.view.state.status === status) return;
        this.setState({ status });
        this.engine.sessionChanged(this);
    }

    activity(label: string, detail?: string) {
        const cur = this.view.state.activity;
        if (cur?.label === label && cur.detail === detail) return;
        // A retry during an idle compaction is still one: the GUI keeps what takes over from it enabled.
        this.setState({ activity: { label, since: cur?.label === label ? cur.since : Date.now(), detail, ...(this.idleCompacting ? { idle: true } : {}) } });
    }

    // -----------------------------------------------------------------------
    // A removed CLI account (#410): nothing runs on an account the user didn't choose.

    nativeSearch(): boolean {
        return searchesNatively(this.model?.provider, this.settings());
    }

    /** A model that runs whole turns only (an ACP agent, Antigravity) can't answer one-off requests: what to change instead. */
    private oneOffRefused(e: unknown, target: { model: ModelInfo }, what: string): RpcError | undefined {
        if (!(e instanceof WholeTurnsOnly)) return undefined;
        const set = this.settings().smallModel === modelRef(target.model);
        return new RpcError(`${providerLabel(target.model.provider)} can't ${what}. Choose ${set ? "another" : "a"} small model in Settings.`, "no_model");
    }

    tools(): Tool<any>[] {
        return [...builtinTools(this.model?.provider, this.settings(), skillTool(this.ws.skills)), ...CRON_TOOLS, ...SESSION_TOOLS, ...(this.toolState.suggest && this.guestOf === undefined ? SUGGEST_TOOLS.filter((t) => offered(t, this.settings())) : []), ...(this.toolState.notes?.scope() ? NOTE_TOOLS : []), ...(this.toolState.servers ? SERVER_TOOLS : []), ...(onServer() ? [] : THEME_TOOLS), ...this.ws.mcp.tools()];
    }

    toolMeta(call: ToolCallPart): ToolMeta {
        const tool = BUILTIN_TOOLS.find((t) => t.name === call.name) ?? CRON_TOOLS.find((t) => t.name === call.name) ?? SESSION_TOOLS.find((t) => t.name === call.name) ?? SUGGEST_TOOLS.find((t) => t.name === call.name) ?? NOTE_TOOLS.find((t) => t.name === call.name) ?? SERVER_TOOLS.find((t) => t.name === call.name) ?? (onServer() ? undefined : THEME_TOOLS.find((t) => t.name === call.name)) ?? (call.name === "Skill" ? (skillTool(this.ws.skills) as Tool<any> | undefined) : undefined) ?? this.ws.mcp.tools().find((t) => t.name === call.name);
        let title = call.name;
        try {
            if (tool) title = tool.title(call.input ?? {});
        } catch {
            // the bare name
        }
        return { title, category: (tool?.category ?? (call.name.startsWith("mcp__") ? "mcp" : undefined)) as ToolCategoryId | undefined };
    }

    /**
     * Where an agent on `provider` starts while the session is in another worktree. Claude Code keeps its folder with its
     * session and goes back to a worktree it entered as it resumes, from where it was started: the session's folder. Any
     * other agent works in the folder Cavvy gives it: the worktree.
     */
    private placeAgent(provider: string | undefined) {
        if (this.claims.workingIn) this.toolState.cwd = baseCli(provider) === "claude-code" ? this.ws.cwd : this.claims.workingIn.path;
    }

    /** What it delegated stops with it. */
    dropAgent() {
        void this.agent?.dispose();
        this.agent = undefined;
    }

    makeAgent() {
        if (!this.model || !this.client) return;
        this.dropAgent();
        this.placeAgent(this.model.provider);
        this.agent = new Agent({
            session: this.session,
            // Made in a worktree of its own, on no branch (createInOwnWorktree): its agent names the branch.
            ...(this.session.meta.from && !this.session.meta.onBranch ? { appendSystemPrompt: ownWorktreeNote(this.session.meta.startedOn) } : {}),
            ...(this.side ? { context: () => this.side?.context ?? [] } : {}),
            trusted: () => this.ws.trusted,
            skills: () => this.ws.freshSkills(),
            model: this.model,
            client: this.client,
            settings: () => this.settings(),
            approvedMcpServers: () => this.ws.mcp.approvedServers(),
            checker: this.checker,
            classifier: this.classifier,
            tools: () => this.tools(),
            mode: { get: () => this.mode, set: (m) => this.setMode(m, { fromAgent: true }) },
            toolState: this.toolState,
            nativeWebSearch: this.nativeSearch(),
            // Which models Claude Code and Codex can delegate to.
            listings: () => this.engine.listings,
            host: {
                emit: (e) => this.stream.onEvent(e),
                othersWorkingIn: (folders, since, all, until) => this.engine.othersIn(this, folders, since, all, until),
                anothersWorktrees: (places) => this.claims.anothersWorktrees(places),
                madeSince: (since) => this.claims.madeSince(since),
                askPermission: (req) => this.interactions.askPermission(req),
                saveRules: (rules, scope) => {
                    try {
                        for (const r of rules) addPermissionRule(scope, this.ws.cwd, "allow", r);
                    } catch (e) {
                        this.notice(`Allowed for this session only; the rule wasn't saved. ${redact((e as Error).message)}`, "warn");
                    }
                    // With every open folder that reads the same file (a worktree made for a session, its main checkout's).
                    this.engine.localSettingsChanged(this.ws.cwd);
                },
                ui: {
                    onScreen: () => this.engine.sessionShown(this.id),
                    askQuestion: (q, options, multi) => this.interactions.askQuestion(q, options, multi),
                    askWhileWorking: (q, options, work) => this.interactions.askQuestion(q, options, false, work),
                    askQuestionAttaching: (q, options, multi, as) => this.interactions.askQuestionAttaching(q, options, multi, as),
                    approvePlan: (plan) => this.interactions.approvePlan(plan),
                    requestSecret: (name, purpose, signal) => this.interactions.requestSecret(name, purpose, signal),
                    requestSignIn: (req, signal) => this.interactions.requestSignIn(req, signal),
                    askSignIn: (req, then) => this.askSignIn(req, then),
                    confirm: (req, signal) => this.interactions.confirm(req, signal),
                    // Themes show in this machine's windows: a server's sessions have none of their own.
                    ...(onServer() ? {} : { showTheme: (id: string | null, entry?: ThemeEntry, replaced?: ThemeReplaced) => this.engine.showTheme(id, entry, replaced), themeWindows: () => this.engine.themeWindows(), themeShowing: () => this.engine.themeShowing() }),
                },
                drainQueued: (record, admit, id) => this.steered.drainQueued(record, admit, id),
                drainWaiting: (record) => this.steered.drainWaiting(record),
                unsteered: (steers) => this.steered.unsteered(steers),
                placingTurn: () => this.running.prompt !== undefined,
                wake: (w) => this.wakeTurns.adopt(w),
                backgroundChanged: () => {
                    // Named at once: one that's asking the user sends nothing more until it's answered, and its card outlives the turn.
                    for (const a of this.view.agents) if (a.status === "running" || a.status === "waiting") this.runs.nameTask(a);
                    this.background.syncBackground();
                },
                // A task's end is a notice of the window's (notifyBackground), not a line in the transcript too.
                announcesBackgroundEnds: true,
            },
            helpers: agentHelpers(() => this.settings(), { complete: (s, p, sig) => this.oneShot.complete(s, p, sig), sample: this.oneShot.sample }),
        });
        if (this.session.model === undefined && this.model) this.session.setModel(modelRef(this.model));
        // Left in Bypass, it opened in another mode: the model hears of it, as of any switch. Opened in Bypass, it hears
        // that: Bypass may have been picked just before it was left, with the model still told to plan.
        if (this.leftIn) this.agent.noteModeChange(this.leftIn, this.mode);
        else if (this.opened && this.mode === "bypassPermissions") this.agent.noteModeNow();
        this.opened = false;
        // A side chat's model hears what it is with the first question (an agent made again before then too).
        if (this.side && !this.session.messageCount) this.agent.addReminder(sideChatReminder(this.side.context));
        this.leftIn = undefined;
    }

    // -----------------------------------------------------------------------
    // Modes and settings

    /** Returns false when the change was refused. */
    setMode(m: PermissionMode, opts: { fromAgent?: boolean } = {}): boolean {
        if (m === "bypassPermissions" && this.mode !== m && !this.bypassAllowed()) {
            this.notice("Bypass mode is off. Start the GUI with --dangerously-skip-permissions, or set permissions.allowBypass in your user settings, to enable it.", "error");
            return false;
        }
        const from = this.mode;
        this.mode = m;
        if (m === "plan" && from !== "plan") this.modeBeforePlan = from;
        if (!opts.fromAgent && this.agent && from !== m) {
            // Before the first prompt only plan mode is news: the model has to know it may only plan. Any other
            // mode is where the session starts, so a note still queued (of plan mode, or one a rewind to the start kept) goes.
            if (!this.conversationStarted) this.agent.dropStateNote("mode");
            if (this.conversationStarted || m === "plan") this.agent.noteModeChange(from, m);
        }
        this.setState({ mode: m, bypassAllowed: this.bypassAllowed() });
        this.records.recordState();
        return true;
    }

    fastModeEnabled(): boolean {
        return Boolean(this.model?.supportsFastMode && (this.session.fastMode ?? this.settings().fastMode));
    }

    setFastMode(enabled: boolean) {
        if (enabled && !this.model?.supportsFastMode) throw new Error("Fast mode is not available for this model/backend. Refresh the model list to check for updates.");
        if (this.busy) throw new Error("Change speed once this response is done, or interrupt it first.");
        this.session.setFastMode(enabled);
        this.setState({ fastMode: this.fastModeEnabled() });
    }

    setEffort(e: EffortLevel) {
        this.effort = e;
        this.setState({ effort: e });
        this.records.recordState();
    }

    workspaceChanged() {
        // Another reviewer's verdicts don't stand for the one now chosen.
        if (this.ws.settings.reviewModel !== this.reviewer) {
            this.reviewer = this.ws.settings.reviewModel;
            this.classifier.clearCache();
        }
        this.setState({ mcp: this.ws.mcpStatus(), bypassAllowed: this.bypassAllowed() });
    }

    // -----------------------------------------------------------------------
    // Timeline building

    notice(text: string, level: "info" | "warn" | "error" = "info", data?: NoticeData) {
        const turn = this.stream.currentTurn();
        this.stream.closeOpen();
        const block = liveNotice(this.transcript.newId(), level, text, data);
        // Shown, not kept (a backend's turn logs its steps, this among them): not in the turn store either.
        if (!this.records.backendTurn(turn.id)) this.transcript.liveNotice(block.id);
        this.op({ op: "block", turnId: turn.id, block });
    }

    /**
     * An account switch's notice (or the tasks one stopped), as the session kept it: when it took the place of the
     * switch before it (`merged`), that switch's line says it, where it is. The session's rule decides, not what's
     * shown since: a notice that isn't kept (a status line) doesn't split a run of switches live either, so a
     * reopened session shows the same lines (#426).
     */
    switchNotice(n: TurnNotice, merged: boolean) {
        const provider = n.account?.provider;
        const at = merged && provider ? this.lastSwitchBlock(provider) : undefined;
        if (at) {
            this.op({ op: "block.patch", turnId: at.turnId, blockId: at.blockId, patch: { text: n.text, account: n.account } });
            return;
        }
        const turn = this.stream.currentTurn();
        this.stream.closeOpen();
        this.op({ op: "block", turnId: turn.id, block: noticeBlock(n, this.transcript.newId()) });
    }

    /** The line of the latest switch on `provider` the transcript shows: the one a merged switch says itself in. */
    private lastSwitchBlock(provider: string): { turnId: string; blockId: string } | undefined {
        for (let i = this.view.turns.length - 1; i >= 0; i--) {
            const t = this.view.turns[i]!;
            if (t.archived) return undefined;
            for (let j = t.blocks.length - 1; j >= 0; j--) {
                const b = t.blocks[j]!;
                if (b.t === "notice" && b.account?.provider === provider) return { turnId: t.id, blockId: b.id };
            }
        }
        return undefined;
    }

    /** It did work: it goes up the sidebar, and its file says so (Session.worked). */
    worked(at: number) {
        this.lastActive = at;
        this.session.worked(at);
    }

    latestCheckpoint(): number | undefined {
        const digest = this.session.historyDigest;
        return digest ? digest.latestCheckpoint : latestCheckpointOf(this.session.messages);
    }

    snapshotId(): number | undefined {
        return this.running.checkpoint(this.latestCheckpoint());
    }

    endTurn(reason: TurnEndReason) {
        this.stream.turnEnded();
        const turnId = this.turnId;
        if (!turnId) return;
        const turn = findTurn(this.view, turnId);
        // A call whose work goes on in the background (a sub-agent the CLI keeps running past the turn): it ends when that does.
        const background = new Set((this.agent?.backgroundTasks() ?? []).flatMap((t) => (t.status === "running" && t.toolUseId ? [t.toolUseId] : [])));
        // Tool calls that never finished (interrupted, or not run after a denial).
        for (const b of turn?.blocks ?? []) {
            if (b.t === "tool" && b.status === "running" && background.has(b.id)) continue;
            if (b.t === "tool" && (b.status === "running" || b.status === "streaming" || b.status === "queued" || b.status === "awaiting")) {
                this.stream.patchBlock(b.id, { status: reason === "aborted" ? "error" : "error", summary: reason === "aborted" ? "Interrupted" : "Not run", progress: undefined, receiving: undefined }, turnId);
                // Never ended, so never recorded: what it was about is kept for a reopen all the same.
                if (b.job) this.ui.write({ t: "tool", id: b.id, job: b.job, at: Date.now() });
            }
        }
        // The turns steered messages ended on the way here (drainedTurn) keep the calls that began in them: none of
        // theirs is left under way either. One that never arrived whole goes: there's nothing of it to show.
        for (let i = this.view.turns.findIndex((t) => t.id === turnId); i > 0 && this.view.turns[i]!.prompt?.steered; i--) {
            const earlier = this.view.turns[i - 1]!;
            let changed = false;
            for (const b of [...earlier.blocks]) {
                if (b.t !== "tool" || (b.status === "running" && background.has(b.id))) continue;
                if (b.status === "streaming") this.op({ op: "block.remove", turnId: earlier.id, blockId: b.id });
                else if (b.status === "running" || b.status === "queued" || b.status === "awaiting") this.stream.patchBlock(b.id, { status: "error", summary: reason === "aborted" ? "Interrupted" : "Not run", progress: undefined }, earlier.id);
                else continue;
                changed = true;
            }
            if (changed) this.records.syncTurnAll(earlier.id);
        }
        const status: TurnStatus = reason;
        const end = Date.now();
        this.op({ op: "turn.patch", turnId, patch: { status, endedAt: end, snapshotId: this.snapshotId() } });
        // What it did, then that it ended.
        this.records.syncTurnAll(turnId);
        this.records.forgetSteps(turnId);
        this.records.end(end, status);
        this.records.resume();
        this.engine.turnRunning(this, false);
        this.records.recordState();
        // The turn may have switched branches, here or in the worktree it works in.
        this.claims.refresh(true);
    }

    claimMade() {
        return this.claims.claimMade();
    }

    ownershipChanged() {
        this.claims.ownershipChanged();
    }

    addOwnWorktree(path: string, at: number) {
        this.claims.addOwnWorktree(path, at);
    }

    get folders(): string[] {
        return this.claims.folders;
    }

    writesSince(since: number, until = Infinity) {
        return this.claims.writesSince(since, until);
    }

    /** The session's turn snapshots (none before it's saved). */
    private turnSnapshots(): TurnSnapshots | undefined {
        return TurnSnapshots.for(this.session, this.ws.cwd);
    }

    // -----------------------------------------------------------------------
    // Interactions

    respond(interactionId: string, r: Wire<InteractionResponse> | undefined, far = false) {
        return this.interactions.respond(interactionId, r, far);
    }

    private runningTool(name: string): string | undefined {
        const turn = this.turnId ? findTurn(this.view, this.turnId) : undefined;
        return [...(turn?.blocks ?? [])].reverse().find((b) => b.t === "tool" && b.name === name && b.status === "running")?.id;
    }

    /** How what MCP servers ask for (forms, sampling) reaches the user outside a tool call: @-mentions, prompts. */
    mcpAsker(): McpAsker {
        return {
            askQuestion: (q, opts, multi) => this.interactions.askQuestion(q, opts, multi),
            sample: this.oneShot.sample,
            warn: (m) => this.notice(m, "warn"),
        };
    }

    askSignIn(req: SignInRequest, then?: (signedIn: boolean) => void) {
        return this.interactions.askSignIn(req, then);
    }

    signInTyped(interactionId: string) {
        return this.interactions.signInTyped(interactionId);
    }

    reopenSignIn(watchId: string, far = false) {
        this.interactions.reopenSignIn(watchId, far);
    }

    private makeInteractions() {
        return new Interactions({
            newId: () => this.transcript.newId(),
            cwd: () => this.ws.cwd,
            sessionId: () => this.id,
            busy: () => this.busy,
            setState: (patch) => this.setState(patch),
            setStatus: (status) => this.setStatus(status),
            notify: (kind, text) => this.engine.notify(this, kind, text),
            changed: () => this.engine.sessionChanged(this),
            poke: () => this.schedules.poke(),
            tools: {
                cwd: () => this.toolState.cwd,
                running: (name) => this.runningTool(name),
                has: (id) => Boolean(this.stream.blockIn(this.stream.turnOf(id), id)),
                patch: (id, patch, agent) => agent === undefined ? this.stream.patchBlock(id, patch) : this.op({ op: "agent.block.patch", id: agent, blockId: id, patch }),
                agent: (id) => this.view.agents.find((a) => a.id === id),
                asking: (req) => this.runs.asking(req),
                patchAgent: (id, patch) => this.runs.patch(id, patch),
            },
            storePlan: (id, text) => this.plans.store(id, text),
            abort: () => this.abort?.abort(),
            clearSecrets: () => this.toolState.secrets?.clear(),
            signIns: {
                recipes: () => signInRecipes(this.settings().signIns),
                // Loaded with the first sign-in: what reaches a server isn't needed to start.
                machine: async (name, account) => (await import("../servers/sign-in-host")).signInMachine(name, { away: this.engine.away, account, signedIn: (recipe, acct) => (recipe.provider ? this.engine.keys.cliSignedIn(recipe.provider, acct) : Promise.resolve()) }),
                // On a server, the window is on the user's own machine: it brings a sign-in's port over.
                windowForwards: () => this.engine.away,
                wakes: () => this.toolState.wakes,
                watchers: () => this.toolState.watchers,
                save: (recipe) => {
                    updateSettings("user", this.ws.cwd, (s) => { s.signIns = [...(Array.isArray(s.signIns) ? s.signIns : []).filter((r) => (r as { id?: unknown })?.id !== recipe.id), recipe]; });
                    // Read again, so the next request in this session (or any other that's open) finds it.
                    this.engine.reloadSettings();
                },
            },
        });
    }

    forgetSecret(name: string) {
        if (!this.toolState.secrets?.forget(name)) throw new RpcError("This session doesn't hold a secret by that name.", "not_found");
    }

    handOffPlan(interactionId: string, note: string): boolean {
        return this.interactions.handOffPlan(interactionId, note);
    }

    // -----------------------------------------------------------------------
    // Prompts

    /**
     * A message from the GUI: a prompt, a slash command, or `!command`. Queued while busy: to steer
     * the running turn with or to wait for its end (`mode`, else the followUpBehavior setting).
     */
    async send(text: string, attachments?: AttachedPart[], literal = false, mode?: FollowUp): Promise<{ queued: boolean }> {
        // Another switch can start while it waits for one.
        while (this.models.switching) await this.models.switching.catch(() => undefined);
        this.git.checkCommitting();
        if (this.closed) throw new Error("This session was closed.");
        // No await between this check and queueing/dispatch: a switch must not change the model we checked.
        this.checkPdfs(attachments);
        const trimmed = text.trim();
        if (!trimmed && !attachments?.length) return { queued: false };
        // These answer here and send nothing to the model, so what's attached would be lost: the message stays in the box.
        const bare = literal || !attachments?.length ? undefined : trimmed.match(/^\/(compact|loop|schedules|trust|btw)(?=\s|$)/i)?.[1]?.toLowerCase();
        if (bare) throw new RpcError(`/${bare} doesn't take attachments. Send them in a message of their own.`, "no_attachments");
        // A mistyped command isn't sent to the model; the GUI offers to send it as a message.
        const unknown = literal ? undefined : this.unknownCommand(text);
        if (unknown) throw new RpcError(`Unknown command /${unknown}`, "unknown_command");
        // /goal answers at once, even mid-turn; only a new goal waits its turn in the queue, with what's attached.
        const goal = literal ? undefined : trimmed.match(/^\/goal(?:\s+([\s\S]*))?$/i);
        if (goal && this.goals.nativeGoals()) {
            if (attachments?.length && parseGoalCommand(goal[1] ?? "").kind !== "set") throw new RpcError("Only /goal <condition> takes attachments.");
            if (this.goals.nativeGoalCommand(trimmed, goal[1] ?? "")) return { queued: false };
        } else if (goal && !(this.busy && parseGoalCommand(goal[1] ?? "").kind === "set")) {
            await this.goals.goalCommand(goal[1] ?? "", attachments);
            return { queued: false };
        }
        // /btw asks in the side chat, at once, even mid-turn: nothing of it comes here. Without a question, there's
        // nothing to open one with: a window shows the side chat's tab, which asks for one.
        const btw = literal || this.side ? undefined : trimmed.match(/^\/btw(?:\s+([\s\S]*))?$/i);
        if (btw) {
            if (btw[1]?.trim()) await this.engine.sideChats.openSideChat(this, btw[1]);
            return { queued: false };
        }
        if (this.busy) {
            const q = this.queue.add({ text, attachments, literal: literal || undefined, mode: mode ?? followUpDefault(this.settings().followUpBehavior) });
            if (q.mode === "steer" && !this.waits(q)) {
                this.toolState.wakes?.resume();
                this.agent?.queueChanged();
            }
            // Back before an idle compaction is done: it stops, and this runs on the cache that's still warm.
            if (this.idleCompacting) this.abort?.abort();
            return { queued: true };
        }
        const message = { text, attachments, literal: literal || undefined };
        const gone = this.models.runsHere(message) ? undefined : this.models.needsAccount();
        if (gone) {
            this.models.holdForAccount(gone, message);
            return { queued: true };
        }
        void this.dispatch(text, attachments, literal).catch((e) => this.notice(redact((e as Error).message), "error"));
        return { queued: false };
    }

    /** A PDF the session's model can't read is refused before it's sent. */
    checkPdfs(attachments: AttachedPart[] | undefined) {
        const pdf = attachments?.find((p) => p.type === "file" && p.kind === "pdf");
        if (pdf && this.model && !readsPdf(this.model)) throw new RpcError(`${this.model.name ?? this.model.id} can't read PDFs. Remove ${pdf.name}, or switch to a model that can.`, "pdf_unsupported");
    }

    /** The /name a message starts with when it names no command this server or the project has. */
    unknownCommand(text: string): string | undefined {
        const c = slashCommand(text);
        if (!c || SERVER_COMMANDS.has(c.name) || this.ws.commands.some((x) => x.name === c.name) || pluginCommandFor(this.ws.commands, c.name) || this.ws.freshSkills().some((s) => s.userInvocable && s.name === c.name)) return undefined;
        // An MCP server's prompt.
        if (c.name.startsWith("mcp__") && this.ws.mcp.promptCommands().some((p) => p.command === c.name)) return undefined;
        // One the session's agent CLI runs itself (Claude Code's /code-review, a skill).
        const provider = this.agent?.model.provider;
        const commands = this.engine.cliCommands(provider, this.ws.cwd);
        // Until this workspace has reported its skills, let Claude Code resolve them.
        if ((baseCli(provider) === "claude-code" && commands === undefined) || commands?.has(c.name)) return undefined;
        return c.name;
    }

    /** /trust: the folder trusted by the user (saved), not for this session only; that turns on what needs it (diagnostics after edits). */
    private async trustCommand() {
        const cwd = this.ws.cwd;
        if (trustedByUser(cwd)) return this.notice(`You've trusted ${cwd}.`);
        await this.engine.trustProject(cwd, true);
        this.notice(trustedByUser(cwd) ? `Trusted ${cwd}. Edits are checked for errors now.` : `Trusted ${cwd} for this run only.`, trustedByUser(cwd) ? "info" : "warn");
    }

    /** `admitted`: its UserPromptSubmit hooks went already, with what they added (Queued.admitted). */
    async dispatch(text: string, attachments?: AttachedPart[], literal = false, admitted?: { context?: string }) {
        if (literal) return this.startTurn(isAgentBackend(this.client) ? asWords(text) : text, { display: text, attachments, admitted });
        const trimmed = text.trim();
        if (trimmed.startsWith("!") && !attachments?.length) return this.runUserShell(trimmed.slice(1).trim());
        if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
            const [, name = "", args = ""] = trimmed.match(/^\/(\S+)\s*([\s\S]*)$/) ?? [];
            const cmd = name.toLowerCase();
            if (cmd === "compact") return void (await this.compact(args.trim() || undefined));
            if (cmd === "loop") {
                const r = this.schedules.loop(args);
                return this.notice(r.text, r.level ?? "info");
            }
            if (cmd === "schedules") {
                const r = this.schedules.manage(args) ?? { text: this.scheduleList() };
                return this.notice(r.text, r.level ?? "info");
            }
            if (cmd === "goal") return this.goals.nativeGoals() ? this.startTurn(trimmed, { display: trimmed, kind: "command", attachments }) : this.goals.goalCommand(args, attachments);
            if (cmd === "trust") return this.trustCommand();
            if (cmd === "init") return this.startTurn(INIT_PROMPT, { display: "/init", kind: "command", attachments });
            if (cmd === "review") return this.startTurn(reviewPrompt(args.trim()), { display: `/review${args.trim() ? ` ${args.trim()}` : ""}`, kind: "command", attachments });
            const skill = this.ws.skills.find((s) => s.userInvocable && s.name === cmd);
            const provider = this.agent?.model.provider;
            // A bare name finds a plugin's command only when nothing else has it: a command, a skill, or one of the agent CLI's own.
            const custom = this.ws.commands.find((c) => c.name === cmd) ?? (skill || this.engine.cliCommands(provider, this.ws.cwd)?.has(cmd) ? undefined : pluginCommandFor(this.ws.commands, cmd));
            // Claude Code loads the plugins itself, so it runs their commands (by full name) with its own handling.
            if (custom?.source === "plugin" && runsPluginCommand(provider, custom.name, this.engine.cliCommands(provider, this.ws.cwd))) return this.startTurn(`/${custom.name}${args.trim() ? ` ${args.trim()}` : ""}`, { display: trimmed, attachments });
            if (custom) return this.startTurn(expandCommand(custom.body, args.trim()), { display: trimmed, kind: "command", attachments });
            const about = skill && `${skill.description}${args.trim() ? `: ${args.trim()}` : ""}`;
            // Claude Code and Codex run skills themselves, with their own handling (allowed-tools and the rest): they're sent the
            // /name, as a CLI with skills of its own is one it has of that name.
            if (skill && cliRunsSkill(provider, cmd, this.engine.cliCommands(provider, this.ws.cwd))) return this.startTurn(trimmed, { attachments, about });
            if (skill) {
                const body = formatSkill(skill, args.trim());
                if (body === undefined) return this.notice(`The ${skill.name} skill is gone: ${skill.file} can't be read.`, "error");
                return this.startTurn(body, { display: trimmed, kind: "command", attachments, mentionsIn: args.trim(), about });
            }
            if (cmd.startsWith("mcp__") && this.ws.mcp.promptCommands().some((p) => p.command === cmd)) return this.runMcpPrompt(cmd, args, trimmed, attachments);
        }
        return this.startTurn(text, { attachments, admitted });
    }

    /** An MCP server's prompt as a slash command: fetched (it may ask the user something first), then sent as the prompt. */
    private async runMcpPrompt(command: string, args: string, display: string, attachments?: AttachedPart[]) {
        // Busy while it's fetched, as a turn is: a message sent meanwhile queues, and Stop cancels it.
        this.busy = true;
        const ac = (this.abort = new AbortController());
        this.setState({ busy: true, status: "running", activity: { label: `Getting /${command}`, since: Date.now() } });
        let r: { text: string; images: AttachedPart[] } | undefined;
        try {
            r = await this.ws.mcp.runPrompt(command, args.trim(), this.mcpAsker(), ac.signal);
            if (ac.signal.aborted) r = undefined;
        } catch (e) {
            if (!ac.signal.aborted) this.notice(redact((e as Error).message), "error");
        } finally {
            this.busy = false;
            this.abort = undefined;
            this.setState({ busy: false, activity: undefined });
            this.setStatus(this.interactions.size ? "waiting" : "idle");
        }
        if (!r) {
            // The message goes back to the composer, as an interrupted one does, with what was queued after it.
            const back = [{ text: display, attachments }, ...this.queue.items];
            this.queue.clear();
            this.engine.draft(this, back.map((q) => q.text).filter((t) => t.trim()).join("\n\n"), back.flatMap((q) => q.attachments ?? []));
            return;
        }
        // What the server wrote isn't the user's: only the arguments they typed attach files or resources.
        return this.startTurn(r.text, { display, kind: "command", attachments: [...(attachments ?? []), ...r.images], mentionsIn: args });
    }

    /** `about`: what to name the session after, when the text sent isn't the best guide (a skill's instructions). */
    /** `mentionsIn`: the part of `text` the user wrote, whose @mentions attach files and MCP resources (a skill's or an MCP prompt's text is sent as written). */
    /** `goal`: a turn the goal started (src/agent/goal.ts). */
    private finishTurn(agent: Agent, reason: TurnEndReason | undefined) {
        this.busy = false;
        this.abort = undefined;
        this.running.recorded();
        agent.asked.placeAsked();
        this.interactions.cancelInteractions({ keepDelegated: true, keepBackground: true });
        this.stream.closeOpen();
        this.running.over();
        // Nothing the run steered in comes back once it's over (AgentHost.unsteered).
        this.steered.runEnded();
        this.setState({ busy: false, filesChanged: this.filesChanged(), activity: undefined, persisted: existsSync(this.session.path), todos: this.toolState.todos.map((t) => ({ ...t })) });
        // The turn's closing snapshot comes a moment later: what it found changed counts then.
        void TurnSnapshots.for(this.session, this.ws.cwd)?.settled().then(() => {
            const filesChanged = this.filesChanged();
            if (filesChanged !== this.view?.state.filesChanged) this.setState({ filesChanged });
            // Where its changes were: the header names that worktree when it's not the session's own folder.
            this.claims.refresh();
        });
        this.setStatus(reason === "error" ? "error" : this.interactions.size ? "waiting" : "idle");
        // A CLI's goal shows as waiting for the user once its turn is over.
        if (this.goals.native.current) this.goals.goalChanged();
        this.flush();
        this.engine.sessionChanged(this);
    }

    private notifyTurn(reason: TurnEndReason | undefined) {
        const elapsed = Date.now() - this.turnStartedAt;
        const notify = () => {
            if (reason && reason !== "aborted" && (reason === "error" || elapsed >= notifyAfterMs(this.settings()))) {
                // What it suggested this turn and still waits for the user, said with it.
                const suggested = this.suggestions.pendingThisTurn();
                const also = suggested ? ` · suggested ${suggested} task${suggested === 1 ? "" : "s"}` : "";
                this.engine.notify(this, reason === "error" ? "error" : "done", reason === "error" ? `Stopped with an error${also}` : `Finished in ${turnDuration(elapsed)}${also}`);
            }
        };
        // While a goal keeps going its turns don't each notify: the goal says when it stops (GoalHost.alert).
        if (!(this.goal.active && this.goal.view()?.state !== "paused")) notify();
    }

    private wakeTurn(text: string, opts: { display: string; adopt?: BackendWake; wakes?: Wake[]; from?: { id: string; title: string } }) {
        void this.startTurn(text, { ...opts, kind: "wake" }).catch((e) => this.notice(redact((e as Error).message), "error"));
    }

    /** `adopt`: a wake turn its agent CLI started by itself (AgentHost.wake): nothing is sent, the turn takes its events. */
    async startTurn(text: string, opts: { display?: string; kind?: "prompt" | "command" | "wake"; attachments?: AttachedPart[]; about?: string; mentionsIn?: string; wakes?: Wake[]; goal?: boolean; adopt?: BackendWake; admitted?: { context?: string }; from?: { id: string; title: string }; /** How this prompt's run ended, said before what's queued runs; kept: whether the prompt was stored. True back: the prompt went back to its composer, so its turn comes off the transcript once it ends (as reopening the session would have it), what it said kept with the session. */ ran?: (reason: TurnEndReason, kept: boolean) => boolean | void; /** Its UserPromptSubmit hooks decided (RunOptions.admission). */ admission?: (blocked?: string) => void } = {}) {
        // The user's own turn overtakes a pending goal check, and a paused goal picks up after it. A scheduled prompt
        // leaves a paused goal paused; the resume after a usage limit is the exception, as in Claude Code.
        // A watch's events don't either: they aren't the user's.
        if (!opts.goal && opts.kind !== "wake" && (!this.scheduledLabel || this.scheduledResume)) this.goal.userTurn();
        // This turn's end decides for the goal.
        this.goals.defer();
        if (!this.agent) {
            await this.ready.catch(() => undefined);
            if (this.closed) return;
            if (!this.agent) {
                this.notice(NO_MODEL, "error");
                return;
            }
        }
        // The session's CLI account was removed (#410): nothing is stored or sent. A message of the user's that gets
        // here (a command's prompt) waits for an account as one sent does; a watch's events go back in their queue.
        const gone = opts.adopt ? undefined : this.models.needsAccount();
        if (gone) {
            if (opts.wakes) return void this.toolState.wakes?.requeue(opts.wakes);
            if (!opts.goal && !this.scheduledLabel && opts.kind !== "wake") return this.models.holdForAccount(gone, { text: opts.display ?? text, attachments: opts.attachments });
            return this.notice(removedAccountNote(getProvider(gone.provider)?.name ?? gone.provider, gone.id, false), "warn");
        }
        this.git.checkCommitting();
        const agent = this.agent;
        this.busy = true;
        // A CLI's goal shows as waiting for the user while no turn runs: a turn starting (the goal's next, Codex's
        // own, adopted here) makes it active again (#431). The goal's own events may not come until the turn ends.
        if (this.goals.native.current) this.goals.goalChanged();
        this.idleCompact.disarm();
        const scheduled = this.scheduledLabel;
        this.scheduledLabel = undefined;
        // The user's own turn: a resume waiting for the usage limit isn't needed.
        if (!scheduled) this.schedules.userSent();
        // What a stop held back may start turns again: this one is the user's.
        if (!scheduled && opts.kind !== "wake") this.toolState.wakes?.resume();
        let settled!: () => void;
        this.turnDone = new Promise<void>((r) => (settled = r));
        const ac = (this.abort = new AbortController());
        this.turnStartedAt = Date.now();
        this.suggestions.startTurn();
        this.worked(this.turnStartedAt);
        const display = opts.display ?? text;
        const index = this.session.messageCount;
        // No imagesKey yet: @mentioned images join the prompt's own once mentions are expanded below.
        const attached = attachedPrompt(opts.attachments, false);
        // One the CLI has, as far as it's known: a schedule's "/tmp is full" is words (and so is one sent as words: asWords).
        const cliCommand = (opts.kind ?? "prompt") === "prompt" && isAgentBackend(this.client) && slashCommand(text) !== undefined && !this.unknownCommand(text);
        const turn: Turn = {
            id: this.transcript.newId(),
            prompt: { text: display, ...attached, ...(opts.kind === "command" || cliCommand ? { command: true } : {}), ...(scheduled ? { scheduled } : {}), ...(opts.kind === "wake" ? { wake: true, ...(opts.adopt ? { background: true as const } : {}) } : { index }), ...(opts.from ? { from: opts.from } : {}) },
            blocks: [],
            status: "running",
            startedAt: this.turnStartedAt,
            pos: { seg: this.transcript.currentSegment, index },
        };
        this.op({ op: "turn", turn });
        this.running.begin(turn.id, { seg: this.transcript.currentSegment, index }, this.latestCheckpoint());
        if (this.backendModel()) this.records.noteBackend(turn.id);
        this.stream.turnStarted();
        this.records.start(index, this.turnStartedAt);
        this.engine.turnRunning(this, true);
        // The mode and effort it's sent with, once the session is going to be on disk.
        if (this.ui.state.mode !== this.mode || this.ui.state.effort !== this.effort) this.records.recordState({ force: true });
        this.setState({ busy: true, status: "running", activity: { label: "Thinking", since: this.turnStartedAt } });
        this.engine.sessionChanged(this);
        // The prompt's bubble goes out now, not with the next batch: the user is waiting to see it.
        this.flush();
        // A command's own text says more than "/init"; a greeting says nothing, so a later prompt names it.
        // A goal's turns are about its condition, not the instructions around it.
        const about = opts.about ?? (opts.goal ? (this.goal.condition ?? display) : reviewGist(opts.kind === "command" ? text : display));
        if (opts.kind !== "wake") this.titles.consider(about);

        let reason: TurnEndReason | undefined;
        /** The prompt went back to its composer (ran): its turn comes off the transcript once it ends. */
        let withdraw = false;
        try {
            // An agent CLI (Claude Code, Codex) has its own, with its own git status: Cavvy's is built (git read for it,
            // MCP servers waited for) once a turn goes to a model Cavvy prompts itself.
            if (!this.session.meta.system && !isAgentBackend(this.client)) await this.freezeSystemPrompt(ac.signal);
            if (ac.signal.aborted) {
                // Nothing was sent: a message goes back to the input box; events go back in their queue.
                if (opts.wakes) this.toolState.wakes?.requeue(opts.wakes);
                // The CLI's own turn goes on without it: nothing is put back.
                else if (!opts.adopt) this.engine.draft(this, display, opts.attachments);
                reason = "aborted";
                this.endTurn("aborted");
            } else {
                const parts = await this.preparePrompt(text, opts, ac.signal);
                // The images as they'll be kept, mentioned ones too: what promptImages returns, so what the key is of.
                const images = parts.filter((p): p is AttachedPart => p.type === "image");
                this.running.promptHas(images);
                // Kept beside the session as it's sent: shown again (promptImages), they're read from there.
                if (images.length) this.transcript.keepToolImages(images as ImagePart[]);
                if (images.length) this.op({ op: "turn.patch", turnId: turn.id, patch: { prompt: { ...turn.prompt!, ...attachedPrompt(images) } } });
                const before = this.session.messageCount;
                // The user's own prompt, sent now (not an event's, nor a turn its CLI began by itself).
                if (opts.kind !== "wake" && !opts.adopt) this.suggestions.tell();
                reason = await agent.run(parts, { signal: ac.signal, display, kind: opts.kind, cliCommand, ...(opts.adopt ? { adopt: opts.adopt } : {}), admitted: opts.admitted, ...(opts.from ? { from: opts.from } : {}), ...(opts.admission ? { admission: opts.admission } : {}) });
                this.sending.stopped(agent);
                withdraw = opts.ran?.(reason, this.session.messageCount > before) === true;
            }
        } catch (e) {
            const message = `Unexpected error: ${redact((e as Error).message)}`;
            this.session.recordNotice("error", message);
            this.notice(message, "error");
            reason = "error";
            this.endTurn("error");
        } finally {
            this.finishTurn(agent, reason);
            settled();
        }
        if (withdraw && !this.closed) this.withdrawTurn(turn.id);
        this.notifyTurn(reason);
        if (reason && !this.closed) this.schedules.turnEnded(reason, agent.limitStop);
        this.signInOffer.turnEnded(reason, agent, opts.kind === "wake" ? "wake" : scheduled ? "schedule" : "user");
        const queued = Boolean(this.sending.nextQueued());
        if (ac.signal.aborted) void this.goal.afterTurn("aborted", index, Boolean(opts.goal));
        // What was queued goes first. If none of it is a turn (a !command, /compact), the goal takes this turn's end after it.
        else if (queued && reason) this.goals.defer({ reason, from: index, goal: Boolean(opts.goal), startedAt: this.turnStartedAt });
        await this.sending.runQueued(ac.signal.aborted, ac.signal);
        // Nothing the user sent is waiting: the goal decides whether another turn starts.
        if (!ac.signal.aborted && !queued && reason && !this.closed) await this.goal.afterTurn(reason, index, Boolean(opts.goal), this.turnStartedAt);
        this.schedules.poke();
        // Nothing followed it: from here the conversation is idle.
        if (!this.busy && !this.closed) this.idleCompact.arm();
        return reason;
    }

    /** A prompt as it's sent (promptParts), then what was attached to it. */
    async preparePrompt(text: string, opts: { kind?: "prompt" | "command" | "wake"; attachments?: AttachedPart[]; mentionsIn?: string }, signal: AbortSignal, say: (text: string, level: "info" | "warn") => void = (t, l) => this.notice(t, l)): Promise<UserContent[]> {
        const parts = await promptParts(
            text,
            {
                ...opts, skills: this.ws.skills, provider: this.agent?.model.provider,
                own: (scan) => {
                    const tagged = this.engine.tasks.taggedTasks(this, scan);
                    return { parts: tagged.map((t) => ({ type: "text", text: t.text })), attached: tagged.map((t) => `“${t.title}”`) };
                },
            },
            { state: this.toolState, roots: [this.ws.cwd, ...(this.settings().permissions?.additionalDirectories ?? [])], checker: this.checker, mcp: this.ws.mcp, asker: this.mcpAsker(), signal },
            say,
        );
        if (opts.attachments?.length) {
            this.attachmentWarnings(opts.attachments, say);
            parts.push(...opts.attachments);
        }
        return parts;
    }

    /** What the session's model may not take of what's attached to a prompt, or to a message steering a turn. */
    attachmentWarnings(attachments: readonly AttachedPart[], say: (text: string, level: "info" | "warn") => void) {
        if (this.model?.supportsImages === false && attachments.some((a) => a.type === "image")) say(`${this.model.name ?? this.model.id} can't read images: it's told one was attached, not what's in it.`, "warn");
        // Checked when it was sent; the model may have changed while it waited in the queue.
        if (this.model && !readsPdf(this.model) && attachments.some((a) => a.type === "file" && a.kind === "pdf")) say(`${this.model.name ?? this.model.id} can't read PDFs: it's told one was attached, not what's in it.`, "warn");
    }

    /** /schedules in the GUI: the composer shows them too, with buttons. */
    private scheduleList(): string {
        const jobs = this.schedules.scheduler.list();
        if (!jobs.length) return NO_SCHEDULES;
        return ["Schedules (pause, run or delete them above the message box):", ...jobs.map((j) => `• ${jobLine(j)}`)].join("\n");
    }

    /** Esc, or the stop button. `queueBack`: another stop (the session closes, /goal clear), after which nothing that waits goes on. */
    interrupt(o: { queueBack?: boolean } = {}) {
        // Stopped by the user: what watches wake it again only once they send something.
        if (this.abort || this.goals.goalPending()) this.toolState.wakes?.pause();
        // Esc stops the answer: a background sub-agent's prompt isn't the answer's.
        this.interactions.cancelInteractions({ keepBackground: true });
        if (this.abort) {
            this.sending.stopping(this.abort.signal, o.queueBack);
            this.abort.abort();
            this.activity("Interrupting");
        } else {
            // Between goal turns (a check or a retry coming), stop pauses the goal.
            if (this.goals.goalPending()) this.goal.pause("Stopped. It continues after your next message, or /goal resume.");
            this.sending.returnQueued();
        }
    }

    private async freezeSystemPrompt(signal: AbortSignal) {
        const system = await firstSystemPrompt({ cwd: this.ws.cwd, model: this.model!, mcp: this.ws.mcp, signal, waiting: () => this.activity("Connecting MCP servers") });
        if (system !== undefined && !this.closed) this.session.setSystem(system);
    }

    /** `!command` from the input box: the user runs it themselves; the model sees it with the next prompt. */
    private async runUserShell(command: string) {
        if (!command) return;
        this.busy = true;
        this.idleCompact.disarm();
        const ac = (this.abort = new AbortController());
        const turn: Turn = { id: this.transcript.newId(), prompt: { text: `!${command}` }, blocks: [], status: "running", startedAt: Date.now() };
        this.op({ op: "turn", turn });
        this.running.beginShell(turn.id);
        const blockId = this.transcript.newId();
        this.op({ op: "block", turnId: turn.id, block: { t: "shell", id: blockId, command, output: "", running: true } });
        this.setState({ busy: true, status: "running", activity: { label: "Running", since: Date.now(), detail: command.slice(0, 80) } });
        this.worked(turn.startedAt!);
        this.engine.sessionChanged(this);
        this.flush();
        let status: TurnStatus = "done";
        const lines = lineRedactor();
        try {
            const res = await runShell({
                command,
                cwd: this.toolState.cwd,
                timeoutMs: 120_000,
                signal: ac.signal,
                // Marked as the session's, like the commands its agent runs (util/session-processes.ts).
                env: { ...childEnv(this.settings().env), [SESSION_VAR]: this.id },
                // Line by line (the rest comes with the full output at the end).
                onData: (chunk) => {
                    const ready = lines(chunk);
                    if (ready) this.op({ op: "append", turnId: turn.id, blockId, field: "output", text: ready });
                },
            });
            const out = redact(res.output.replace(/\s+$/, ""));
            this.op({ op: "block.patch", turnId: turn.id, blockId, patch: { output: out.slice(-24_000) || "(no output)", exitCode: res.exitCode, running: false } });
            if (res.newCwd && res.newCwd !== this.toolState.cwd) {
                const from = this.toolState.cwd;
                this.toolState.cwd = res.newCwd;
                void this.agent?.hooks.cwdChanged(from);
            }
            if (res.aborted) status = "aborted";
            const text = `<bash-input>${command}</bash-input>\n<bash-stdout>${out.slice(0, 20_000)}</bash-stdout>${res.exitCode ? `\n<bash-exit-code>${res.exitCode}</bash-exit-code>` : ""}`;
            this.agent?.addReminder(`The user ran a shell command themselves (output shown to them):\n${text}`);
        } catch (e) {
            status = "error";
            this.op({ op: "block.patch", turnId: turn.id, blockId, patch: { output: redact((e as Error).message), running: false, exitCode: null } });
        } finally {
            this.op({ op: "turn.patch", turnId: turn.id, patch: { status, endedAt: Date.now() } });
            this.busy = false;
            this.abort = undefined;
            this.running.over();
            this.setState({ busy: false, activity: undefined });
            this.setStatus("idle");
            this.flush();
        }
        await this.sending.runQueued(ac.signal.aborted, ac.signal);
        if (!this.busy && !this.closed) this.idleCompact.arm();
    }

    async compact(instructions?: string, opts: { idle?: boolean } = {}) {
        const idle = Boolean(opts.idle);
        // On the model being switched to, as a prompt would be.
        while (this.models.switching) await this.models.switching.catch(() => undefined);
        this.git.checkCommitting();
        if (this.closed) throw new Error("This session was closed.");
        // A /compact of the user's own takes over from an idle one.
        if (!idle) await this.yieldIdleCompaction();
        if (this.busy) throw new Error("Wait for the current response to finish, or interrupt it first.");
        const agent = this.agent;
        if (!agent) throw new Error("No model is selected.");
        if (this.session.messageCount < 2) throw new Error("Nothing to compact yet.");
        this.idleCompact.disarm();
        this.busy = true;
        this.idleCompacting = idle;
        let done!: () => void;
        if (idle) this.idleDone = new Promise<void>((r) => (done = r));
        const ac = (this.abort = new AbortController());
        const activity = idle ? { label: "Compacting while idle", since: Date.now(), detail: "The prompt cache is about to expire. Send a message to cancel.", idle: true } : { label: "Compacting conversation", since: Date.now() };
        // Idle, it isn't "working" in the sidebar: nothing the user started.
        this.setState(idle ? { busy: true, activity } : { busy: true, status: "running", activity });
        // Not the user's doing: the session doesn't move up the sidebar for it.
        if (!idle) this.worked(Date.now());
        this.engine.sessionChanged(this);
        try {
            await agent.context.compact({ auto: idle, signal: ac.signal, instructions, idle });
        } catch (e) {
            if (!ac.signal.aborted) {
                // An idle one leaves the conversation as it was: worth a word, not an alarm.
                if (idle) this.notice(`Couldn't compact while idle: ${redact((e as Error).message)}. The conversation is unchanged.`, "warn");
                else this.notice(`Compaction failed: ${redact((e as Error).message)}`, "error");
            }
        } finally {
            this.sending.stopped(agent);
            this.busy = false;
            this.idleCompacting = false;
            this.abort = undefined;
            this.setState({ busy: false, activity: undefined });
            if (!idle) this.setStatus("idle");
            done?.();
        }
        // Not awaited: session.compact answers once the compaction is done, not after the next turn.
        // An idle compaction a message cancelled runs that message rather than handing it back.
        void this.sending.runQueued(ac.signal.aborted && !(idle && this.queue.items.length), ac.signal);
    }

    // -----------------------------------------------------------------------
    // Background shells

    /** Restart the session's agent CLI process (/tasks restart): it didn't answer a stop, or new settings wait for its background work. */
    async restartCli(): Promise<void> {
        if (!(await this.agent?.restartBackend())) throw new RpcError("This session has no agent CLI process to restart.", "invalid");
        this.notice("Restarted the agent CLI's process. What it ran in the background was stopped.", "info");
        this.background.syncShells();
    }

    stopBackground(ids?: string[], left = !ids) {
        return this.background.stopBackground(ids, left);
    }

    clearBackground() {
        this.background.clearBackground();
    }

    /** The user stopped a watch from the panel: the agent hears of it with their next message. */
    stopWatch(watchId: string) {
        const w = this.toolState.watchers?.get(watchId);
        if (!w) throw new RpcError("That watch has already ended.", "not_found");
        w.stop();
        this.toolState.watchers!.delete(watchId);
        if (w.kind === "sign-in") this.agent?.addReminder(`The user dismissed the request: ${w.label}. Don't bring it up by yourself. When something they ask for needs that sign-in, ask for it then, with the sign-in tool.`);
        else this.agent?.addReminder(`The user stopped watching ${w.label}. Don't watch it again unless they ask.`);
    }

    /** Watching something (a pull request): kept loaded so the watch goes on with no window open. */
    get watching(): boolean {
        // Or news from one is still to be told: closing would drop it.
        return Boolean(this.toolState.watchers?.size || this.toolState.wakes?.holding);
    }

    killShell(shellId: string) {
        return this.background.killShell(shellId);
    }

    // -----------------------------------------------------------------------

    private async hook(event: HookEvent, payload: Record<string, unknown>, signal?: AbortSignal, settings = sessionHookSettings(this.settings(), this.agent?.model.provider)): Promise<void> {
        await fireHooks(settings, event, { session_id: this.id, ...payload }, this.toolState.cwd, (msg, level = "warn") => this.notice(msg, level), signal);
    }

    /**
     * What a wake would wait for, idle as it is (wake()): a turn coming that it joins ("turn": the user's messages
     * queued, a goal between its turns), or the user ("user": an account to run on, or messages held since a stop or a
     * restart until they send or remove them).
     */
    get wakeWaitsFor(): "turn" | "user" | undefined {
        if (this.models.needsAccount()) return "user";
        if (this.queue.items.length && !this.sending.nextQueued()) return "user";
        return this.queue.items.length || this.goals.goalPending() ? "turn" : undefined;
    }

    /** Messages waiting to go after the turn. */
    get queuedCount(): number {
        return this.queue.items.length;
    }

    /** Nothing running, waiting for the user, or still to be delivered to the model: closing it loses nothing. */
    get idle(): boolean {
        return this.settled(true);
    }

    /** Idle, except that running monitors may be left out: they watch, and a commit needn't wait out their half hour. */
    private settled(monitors: boolean): boolean {
        if (this.busy || this.git.busy || this.sending.nextQueued() || this.interactions.size || this.models.switching || this.goals.goalPending()) return false;
        return this.background.settled(monitors);
    }

    get delegating(): boolean {
        return this.background.delegating;
    }

    /** A turn runs, or sub-agents one left in the background, whose reports start the next. */
    get checking(): boolean {
        return this.busy || this.delegating || (this.agent?.backgroundTasks() ?? []).some((t) => t.kind === "agent" && t.status === "running");
    }

    /** Something of it works now, and doesn't wait for the user. */
    get working(): boolean {
        if (this.status !== "waiting") return this.status === "running" || this.delegating;
        // One of its tasks may wait for the user while another goes on.
        return (this.agent?.delegatedTasks ?? []).some((t) => t.status === "running" && !t.doing?.asking);
    }

    /** Schedules run only while it's loaded: one that will run keeps it open with no window on it (it isn't busy, though). */
    get scheduled(): boolean {
        const s = this.schedules.scheduler;
        return this.carryingOn || this.lending > 0 || s.active > 0 || s.list().some((j) => j.due);
    }

    /** Calls of this machine's tools that another machine asked for and that are running here (lend): it isn't closed meanwhile. */
    private lending = 0;
    /** When a call was last lent through this session (Engine.guestLater). */
    lastLent = 0;
    lentNow() {
        this.lastLent = Date.now();
    }
    /** The server whose session is lent this machine's tools through this one (Engine.lend); undefined for any other session. */
    private lentTo?: string;
    get guestOf(): string | undefined {
        return this.lentTo;
    }
    set guestOf(name: string | undefined) {
        this.lentTo = name;
        // Its tools know they run for another machine: what they'd keep or say for a session here isn't for it.
        this.toolState.forAnother = name !== undefined;
    }
    get guest(): boolean {
        return this.lentTo !== undefined;
    }

    /** A side chat's: whose it is, and that session's conversation as it sees it (src/agent/side-chat.ts). */
    side?: SideChatOrigin;
    /** This session's side chat, while it has one open. */
    sideChat?: string;

    /** The side chat's state, as its parent shows it (its tab's dot): undefined once it's gone. */
    sideChatChanged(id: string | undefined, status?: SessionStatus) {
        this.sideChat = id;
        const now = id ? { id, ...(status && status !== "idle" ? { status } : {}) } : undefined;
        if (JSON.stringify(now) !== JSON.stringify(this.view.state.sideChat)) this.setState({ sideChat: now });
    }
    /** The session there this one lends to: its id, and its name in this machine's own words (Engine.guestFor). */
    guestSession?: { id: string; title: string };
    lendsTo(session: { id: string; title: string }) {
        this.guestSession = session;
    }

    /**
     * Runs a tool of this machine's for a session on another of the user's machines (Engine.lend). What's asked of
     * the user is asked by this session, under this machine's mode and rules, and shown in the session there.
     */
    async lend(tool: Tool<any>, input: Record<string, unknown>, signal: AbortSignal): Promise<{ text: string; isError?: boolean; images?: ImagePart[] }> {
        await this.ready.catch(() => undefined);
        const agent = this.agent;
        // The browser's answer begins as its other "not now" answers do: the session there then uses its own (browser-tools.ts).
        if (!agent) return { text: tool.name.startsWith("Browser") ? "Your Mac's browser isn't available now: Cavvy there has no model set up yet." : "Cavvy on your Mac has no model set up yet, which it needs before it lends its Simulator. Ask the user to set one up there.", isError: true };
        this.lending++;
        this.lentNow();
        try {
            // This machine's rules as they are now: no turn of this session's own reads them again. A file that can't
            // be read just now, or is blank, is being written: it isn't one with fewer rules, and nothing is taken from it.
            // One that isn't valid stays so until the user mends it: said, so the model doesn't call again and again
            // (each call asks its user first).
            if (!this.ws.reloadReadable())
                return {
                    text: loadScopeChecked("user", this.ws.cwd).unreadable
                        ? "Cavvy on your Mac can't use its settings file as it is (it can't be read, or isn't valid). Nothing a server asks runs there until that's fixed. Tell the user, and don't call this again until they have."
                        : "Cavvy on your Mac couldn't read its settings just now. Call it again.",
                    isError: true,
                };
            return await agent.served.runLent(tool, input, signal);
        } finally {
            this.lending--;
            this.lentNow();
        }
    }

    /** Closed with its turn still stopping: its agent may still save files' history as it does (Engine.unload). */
    closedMidTurn = false;

    /** SessionEnd hooks and background shells, when the server stops or the session is closed. */
    async close() {
        this.schedules.dispose();
        this.goals.dispose();
        this.idleCompact.disarm();
        this.abort?.abort();
        this.git.dispose();
        this.titles.dispose();
        this.interactions.dispose();
        this.stream.dispose();
        this.wakeTurns.clear();
        stopWatchers(this.toolState);
        this.toolState.wakes?.dispose();
        this.background.dispose();
        this.transcript.dispose();
        this.flush();
        // What's still going (a turn being interrupted, sub-agents delegated past their turn) as far as it got.
        // How it ends is written too, if that's before the session is let go of.
        this.records.syncSteps(true);
        this.closed = true;
        this.claims.dispose();
        // Delegated tasks still running stop with the session.
        // Commit cancellation kills its process group and removes the index lock.
        // Wait for that bounded cleanup, including reconciliation if HEAD advanced.
        const commit = this.git.pending?.catch(() => undefined);
        const ending = Promise.all([
            this.ws.absent ? undefined : this.hook("SessionEnd", { reason: "exit" }, AbortSignal.timeout(5000)),
            // Its live CLI processes too, and what they run in the background.
            this.agent?.dispose(),
            this.background.killAllShells(),
            this.toolState.lsp?.dispose(),
            this.toolState.browser?.dispose(),
            this.toolState.simulator?.dispose(), this.toolState.computer?.dispose(),
            commit,
        ]);
        try {
            // A turn still running notes how it stopped (the interrupt, what it was retrying) before the file is let go.
            const turn = this.turnDone;
            if (turn && !(await Promise.race([turn.then(() => true), Bun.sleep(closeTiming.turnMs).then(() => false)]))) {
                // Still stopping (the server's own exit doesn't wait long enough for a CLI backend's): noted for it,
                // and the file let go now, so what it writes when it does stop isn't recorded after that.
                await this.agent?.noteStopped();
                this.closedMidTurn = true;
                // Its log too (noting the stop ended the turn there): another process may have the session next.
                this.ui.close();
                this.session.release();
            }
            await ending;
        } finally {
            // The session's, not the agent's: a session whose agent is gone still has its last turn's end to wait for.
            // Only one it has: none is made just to be stopped.
            await TurnSnapshots.existing(this.session)?.stop();
            await commit;
            this.ui.close();
            this.agent?.asked.placeAsked(true);
            this.session.release();
            // Nothing more of it is saved: whatever still reaches the session for a while doesn't keep this with it.
            this.session.onSaving = undefined;
            await this.transcript.save();
        }
    }
}

/** The browser profile a server's sessions use on this Mac: its name, and when this entry for it was added. */
export function lentProfile(server: string): string {
    const added = getServer(server)?.addedAt;
    return added ? `server:${server}:${added}` : `server:${server}`;
}
