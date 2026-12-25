// The interactive terminal app: prompt, transcript rendering, dialogs,
// permission prompts, and wiring between the agent and the screen.

import { thinkingLines, displayTitle, renderTodos } from "./transcript-lines";
import { PromptQueue, otherFollowUp, steers, type QueuedDraft } from "./queue";
import { TuiGoals } from "./goals";
import { Keyboard } from "./keyboard";
import { Composer } from "./composer";
import { Requests } from "./requests";
import { TuiTranscript } from "./transcript";
import { AccountHold } from "./account-hold";
import { WakeQueue, WatcherMap, formatWakes, stopWatchers, wakeDisplay, type Wake } from "../agent/wakes";
import { MODE_COLOR } from "./mode-colors";
import { Screen, type Printable } from "./screen";
import { Editor, imagesIn, plainText, type Draft } from "./editor";
import { followUpDefault, type FollowUp, type StoredQueued } from "../agent/queue-store";
import { TuiKeybindings } from "../keybindings/tui";
import { bold, dim, italic, theme, truncate, width, wrapLine, termCols, termRows, padEnd } from "./ansi";
import { sanitizeLine } from "../util/ansi-text";
import { SelectDialog } from "./dialogs";
import type { Ask as WorktreeAsk } from "./worktree";
import { Activity } from "./activity";
import { PromptLine } from "./prompt-line";
import { BULLET, SPINNER_FRAMES, formatDuration, resultLines, toolLine } from "./components";
import { FileIndex } from "../input/mentions";
import { formatBytes, displayPath } from "../util/files";
import { agentHelpers, builtinTools, searchesNatively } from "../agent/agent-setup";
import { Agent, type AgentEvent, type TurnEndReason } from "../agent/agent";
import { describeTask, endedText, leaveDelegated, leaveShells, SessionBackground } from "../agent/background";
import { isAgentBackend, type BackendWake } from "../backends/types";
import { IdleCompactTimer } from "../agent/idle-compact";
import { fireHooks, type HookEvent } from "../agent/hooks";
import { limitedCodexGoal } from "../agent/goal";
import { sessionHookServices, sessionStartHooks } from "../agent/session-hooks";
import { Notifier } from "./notify";
import { Session } from "../agent/session";
import { appendPromptHistory, loadPromptHistory } from "../agent/prompt-history";
import { SessionSchedules } from "../agent/schedule-host";
import { CRON_TOOLS } from "../agent/schedule-tools";
import { diskPeers } from "../agent/peers";
import { SESSION_READ_TOOLS } from "../tools/session-tools";
import { shortTime } from "../agent/schedule";
import { resetToolState } from "../agent/checkpoints";
import { AccountChange } from "../agent/account-change";
import { firstSystemPrompt } from "../agent/system-prompt";
import { addMemoryNote } from "../agent/memory";
import { loadSettings, loadScope, addPermissionRule, onConfigWarning, type Effort, type Settings } from "../config/settings";
import { APP_NAME, APP_TITLE, APP_VERSION } from "../config/paths";
import { MODE_INFO, type PermissionMode } from "../permissions/modes";
import { PermissionChecker } from "../permissions/checker";
import { OneShot } from "../agent/one-shot";
import { promptParts } from "../agent/prompt-parts";
import { WakeTurns } from "../agent/wake-turns";
import { AutoClassifier } from "../permissions/classifier";
import { McpManager } from "../mcp/manager";
import type { Tool, ToolState } from "../tools/types";
import { killAllShells, runShell, childEnv } from "../tools/bash";
import { clientFor, listAllModels, cachedListings, defaultModelFrom, resolveModelInfo, lookupModel, type ProviderListing } from "../providers/models";
import { fallbackNotice, unavailableReason } from "../providers/model-refs";
import { getProvider } from "../providers/registry";
import { catalogNote, removedAccountNote } from "../providers/accounts";
import { modelRef, parseModelRef, type ImagePart, type ModelInfo, type ProviderClient, type UserContent } from "../providers/types";
import { formatCost, formatTokens } from "../providers/pricing";
import { configuredProviders, storageDescription } from "../auth/credentials";
import { findCli } from "../backends/cli";
import { AGENT_CLIS, agentCli, steersMidTurn } from "../backends/defs";
import { commandList, commandRefusesImages, runCommand, type Command } from "../commands/index";
import { loadCustomCommands, slashCommand, type CustomCommand } from "../agent/custom-commands";
import { sessionCompactAt } from "../backends/compact-at";
import { loadSkills, type Skill } from "../agent/skills";
import { skillTool } from "../tools/skill-tool";
import { pluginsFor } from "../plugins/loader";
import { loadsPluginsNatively, onlyPluginHooks, sessionHookSettings, withoutPluginHooks } from "../plugins/native";
import { redact } from "../util/redact";
import { SESSION_VAR } from "../util/session-processes";
import { SecretStore } from "../agent/secrets";
import { onServer } from "../config/role";
import { SERVER_TOOLS } from "../tools/server-tools";
import { mergeLimits } from "../backends/limits";
import { planLimitKey, type PlanLimits } from "../server/protocol/accounts";
import { keepAwake } from "../agent/keep-awake";

export interface AppInit {
    cwd: string;
    trusted: boolean;
    mode: PermissionMode;
    allowBypass: boolean;
    modelRef?: string;
    resumeFile?: string;
    initialPrompt?: string;
    appendSystemPrompt?: string;
    /** --max-turns: model turns allowed per prompt. */
    maxTurns?: number;
    startupNotes: string[];
    extraAllow?: string[];
    extraDeny?: string[];
    addDirs?: string[];
    effort?: Effort;
    fastMode?: boolean;
    /** Open the session picker at startup (--resume without an id). */
    resumePicker?: boolean;
    /** Default model when settings don't name one (legacy MODEL in Cavvy .env). */
    fallbackModel?: string;
    /**
     * --worktree: its line in the welcome box, and what happens to it on exit: decided first (asking
     * with `ask`, when given), done once the session's shells are gone, returning the lines to print.
     */
    worktree?: { line: string; resume: string; decide: (ask?: WorktreeAsk) => Promise<() => Promise<string[]>>; kept: () => string[] };
}


/** How often the TUI looks at its background shells while one runs (tests shorten it). */
export const backgroundPoll = { ms: 2000 };

export class App {
    readonly hold = new AccountHold(this);
    readonly wakeTurns = new WakeTurns({
        agent: () => this.agent,
        wakes: () => this.toolState.wakes,
        over: () => this.exiting,
        busy: () => this.busy,
        yieldCompaction: () => (this.idleCompacting ? this.yieldIdleCompaction() : undefined),
        queued: () => this.queue.queued.length > 0,
        needsAccount: () => Boolean(this.hold.needsAccount()),
        // A dialog open too.
        settling: () => Boolean(this.switching || !this.agent || this.requests.dialogs.length || this.goals.goalPending()),
        resuming: () => this.schedules.resuming,
        letsGoOf: (provider) => this.accountChange.letsGoOf(provider),
        adopt: (adopt, label) => void this.startTurn(label, { display: label, kind: "wake", adopt }),
        start: (wakes) => void this.startTurn(formatWakes(wakes), { display: wakeDisplay(wakes), kind: "wake", wakes }),
    });
    readonly oneShot = new OneShot({
        model: () => this.model,
        client: () => this.client,
        session: () => this.session,
        listings: () => this.listings,
        settings: () => this.settings,
    });
    readonly transcript = new TuiTranscript(this);
    readonly requests = new Requests(this);
    readonly composer = new Composer(this);
    readonly keyboard = new Keyboard(this);
    readonly goals = new TuiGoals(this);
    readonly queue = new PromptQueue(this);
    screen = new Screen();
    editor = new Editor();
    settings: Settings;
    mode: PermissionMode;
    allowBypass: boolean;
    checker: PermissionChecker;
    classifier: AutoClassifier;
    mcp: McpManager;
    /** The servers' first start, which a SessionStart mcp_tool hook waits for (up to MCP_START_WAIT_MS). */
    private mcpStarting: Promise<unknown> = Promise.resolve();
    files: FileIndex;
    listings: ProviderListing[] = [];
    model?: ModelInfo;
    client?: ProviderClient;
    agent?: Agent;
    session!: Session;
    toolState: ToolState;
    customCommands: CustomCommand[] = [];
    skills: Skill[] = [];
    /** The commands the session's agent CLI said it runs itself (Claude Code's skills and built-ins), by provider. */
    cliCommands?: { provider: string; names: ReadonlySet<string> };
    verbose = false;
    lastResponse = "";
    busy = false;
    /** Compacts a long conversation left idle before its prompt cache expires (src/agent/idle-compact.ts). */
    readonly idleCompact = new IdleCompactTimer({
        plan: (now) => this.agent?.context.idleCompactPlan(now) ?? null,
        // Not while anything waits on the user, or they're typing: they're back.
        // Nor on a CLI account that was removed (#410): nothing runs there.
        ready: () => !this.busy && !this.exiting && !this.switching && !this.requests.dialogs.length && !this.requests.dialogQueue.length && !this.queue.queued.length && this.editor.isEmpty && !this.composer.pendingSubmit && !this.goals.goal?.pending() && !this.hold.needsAccount(),
        run: () => void this.compactIdle(),
    });
    /** The model the session's CLI last said it served, and for which model and account. */
    private served?: { by: string; id?: string };
    private servedKey = (m: ModelInfo) => `${modelRef(m)}|${this.session.accountId(m.provider)}`;
    servedModel(): string | undefined {
        return this.model && this.served?.by === this.servedKey(this.model) ? this.served.id : undefined;
    }
    /** Its CLI said what it used: the model it served, and maybe the window (now on the agent's model). */
    modelUsed(resolved: string | undefined) {
        this.windowSeen();
        if (resolved && this.model) this.served = { by: this.servedKey(this.model), id: parseModelRef(resolved)?.id };
    }
    /** The model's window as the agent has it now: what its CLI said, or as listed. */
    private windowSeen() {
        if (this.model && this.agent) this.model = { ...this.model, contextWindow: this.agent.model.contextWindow };
    }
    cliCommandsAre(provider: string, names: string[]) {
        this.cliCommands = { provider, names: new Set(names) };
    }
    /** A whole reply, for /copy. */
    said(reply: string) {
        this.lastResponse = reply;
    }
    /** Where the session compacts by itself, as last worked out for the footer: that reads settings files, and the footer is drawn all through a turn. */
    private compactFull?: { key: string; at?: number };
    compactPointMoved() {
        this.compactFull = undefined;
    }
    /** Where the session compacts by itself, in tokens of context; undefined where that isn't known or never happens. */
    compactAt(): number | undefined {
        const m = this.model;
        if (!m) return undefined;
        const project = () => {
            let trusted = false;
            try {
                trusted = this.agent?.cliProjectTrusted() ?? false;
            } catch {
                // Can't be checked: its turns run without the project's settings too (Agent.backendTurn).
            }
            return { cwd: this.agent?.cliCwd ?? this.cwd, trusted };
        };
        return sessionCompactAt({ model: m, accountId: this.session.accountId(m.provider), project, served: this.servedModel(), settings: this.settings });
    }
    /** What a full context is, as the window's meter has it: where it compacts, else the model's window. */
    contextFull(): number | undefined {
        const m = this.model, win = m?.contextWindow;
        if (!m || !win) return undefined;
        const key = [this.servedKey(m), this.servedModel(), win, this.agent?.cliCwd, this.agent?.context.contextTokens, this.settings.autoCompact, this.settings.autoCompactThreshold].join("|");
        if (this.compactFull?.key !== key) this.compactFull = { key, at: this.compactAt() };
        return Math.min(this.compactFull.at || win, win);
    }
    /** The task running is an idle compaction: a message sent meanwhile cancels it and runs. */
    idleCompacting = false;
    private idleDone?: Promise<void>;
    /** It's being stopped for something the user asked for: no "Cancelled". */
    private idleYielding = false;

    /** Runs a slash command; false when it isn't one of Cavvy's. */
    command(text: string, draft?: Draft): Promise<boolean> {
        return runCommand(this, text, draft);
    }
    /** The commands there are now. */
    commands(): Command[] {
        return commandList(this);
    }

    /** The user is back (a command): an idle compaction stops, and what they asked for goes ahead. */
    async yieldIdleCompaction() {
        if (!this.idleCompacting) return;
        this.idleYielding = true;
        this.abort?.abort();
        await this.idleDone;
    }
    /** Whether the last renderLive showed just the prompt (no turn, no dialog), to tell when it's back. */
    private wasIdle = false;
    abort?: AbortController;
    /** Set once the startup model choice is done. */
    modelReady = false;
    /** The model of a session resumed at startup, tried before the default. */
    private resumedModel?: string;
    reopenOn(model: string | undefined) {
        this.resumedModel = model;
    }
    /** A model switch in progress; prompts wait for it so they go to the right model. */
    private switching?: Promise<unknown>;
    readonly line = new PromptLine();
    readonly activity = new Activity();
    /** The agent CLIs' plan limits as last reported, by provider and account (/cost shows them). */
    readonly planLimits = new Map<string, PlanLimits>();
    limitsReported(e: Extract<AgentEvent, { type: "limits" }>) {
        const key = planLimitKey(e.limits.provider, e.limits.accountId);
        const prev = this.planLimits.get(key);
        if (!prev || prev.at <= e.limits.at) this.planLimits.set(key, mergeLimits(prev, e.limits, e.partial, e.full));
    }
    /** Each account's plan as its CLI said when this terminal checked it ("max"), by planLimitKey: for /cost's headings. */
    accountPlans = new Map<string, string>();
    showTodos = true;

    toggleTodos() {
        this.showTodos = !this.showTodos;
    }

    toggleVerbose() {
        this.verbose = !this.verbose;
    }

    frame = 0;
    private ticker?: ReturnType<typeof setInterval>;
    private exitResolve!: () => void;
    exiting = false;
    /** Exit has started asking what to do with the worktree. */
    leaving = false;
    readonly notifier = new Notifier({
        settings: () => this.settings,
        focus: () => this.screen.focus,
        interactive: this.screen.interactive,
        cwd: () => this.toolState.cwd,
        sessionId: () => this.session?.meta.id,
        warn: (msg) => this.notice(msg, "warn"),
    });

    constructor(readonly init: AppInit) {
        this.settings = loadSettings(init.cwd, { trusted: init.trusted });
        this.applyCliRules();
        this.mode = init.mode;
        this.allowBypass = init.allowBypass;
        this.checker = new PermissionChecker(() => this.settings, init.cwd);
        this.classifier = new AutoClassifier(undefined);
        this.mcp = new McpManager(init.cwd, () => this.settings, init.trusted, () => this.reloadSettings(), true);
        this.mcp.onChange = () => this.renderLive();
        this.files = new FileIndex(init.cwd);
        // `session`: the one open now (one terminal runs on across /new and /resume), read when a command starts.
        const sessionNow = () => this.session?.meta.id;
        this.toolState = {
            cwd: init.cwd,
            projectRoot: init.cwd,
            get session() {
                return sessionNow();
            },
            fileState: new Map(),
            todos: [],
            shells: new Map(),
            secrets: new SecretStore(),
            wakes: new WakeQueue(),
            watchers: new WatcherMap(),
        };
        this.schedules = new SessionSchedules({
            session: () => this.session,
            settings: () => this.settings,
            idle: () => this.schedulable(),
            identity: () => (this.model ? `${modelRef(this.model)}|${this.session.accountId(this.model.provider)}` : ""),
            run: (prompt, job, label) => this.runScheduled(prompt, label, job.kind === "resume"),
            notice: (text, level) => this.notice(text, level),
            limitLeft: () => this.toolState.wakes?.poke(),
            changed: () => this.renderLive(),
        });
        this.toolState.scheduler = this.schedules.scheduler;
        this.toolState.wakes!.onReady(() => this.wakeTurns.wake());
        // The user's other sessions, read from disk: the terminal can't drive those another process has open.
        this.toolState.peers = diskPeers(() => this.session.meta.id, () => this.cwd);
        (this.toolState.watchers as WatcherMap).onChange = () => this.renderLive();
        // The user's servers, for an agent to set one up, add one or remove one: from their own machine (a server reaches no other).
        if (!onServer()) this.toolState.servers = this.requests.serverSetup();
        this.editor.setHistory(loadPromptHistory(init.cwd));
    }

    /** /loop, cron jobs and the resume after a usage limit (src/agent/schedule.ts). */
    readonly schedules: SessionSchedules;
    /** The next turn to start is a schedule's, not the user's. */
    /** The turn starting is a scheduled prompt ("resume": the one after a usage limit, which picks a paused goal up again). */
    private scheduledTurn: boolean | "resume" = false;

    /** A scheduled prompt may start now: nothing running (an idle compaction gives way), waiting, or being set up. */
    private schedulable(): boolean {
        // A goal between its turns (checking, retrying, waiting on background work) goes first: scheduled prompts wait for it.
        // Nor while the session's CLI account is gone (#410): they run once the user picks another.
        return (!this.busy || this.idleCompacting) && !this.requests.dialogs.length && !this.requests.dialogQueue.length && !this.switching && !this.composer.pendingSubmit && !this.exiting && this.modelReady && Boolean(this.session) && !this.goals.goal?.pending() && !this.hold.needsAccount();
    }

    private async runScheduled(prompt: string, label: string, resume = false): Promise<unknown> {
        // An idle compaction stops: the prompt runs on the cache that's still warm, not alongside it.
        if (this.idleCompacting) await this.yieldIdleCompaction();
        // A line of its own, so it doesn't read as part of the answer before it.
        this.print(["", theme.muted(`⏱ ${label}`)]);
        this.scheduledTurn = resume ? "resume" : true;
        // Codex stopped its goal at the limit: the resume makes it active again, for Codex to go on with.
        return this.submitText(resume && limitedCodexGoal(this.goals.native.current) ? "/goal resume" : prompt).finally(() => (this.scheduledTurn = false));
    }

    get cwd(): string {
        return this.init.cwd;
    }

    private applyCliRules() {
        const p = (this.settings.permissions ??= {});
        if (this.init.extraAllow?.length) p.allow = [...(p.allow ?? []), ...this.init.extraAllow];
        if (this.init.extraDeny?.length) p.deny = [...(p.deny ?? []), ...this.init.extraDeny];
        if (this.init.addDirs?.length) p.additionalDirectories = [...(p.additionalDirectories ?? []), ...this.init.addDirs];
        if (this.init.effort) this.settings.effort = this.init.effort;
    }

    /**
     * The user trusted the folder (/trust) after it was opened untrusted: its
     * project settings (language servers among them), commands and skills
     * apply from now on. True if anything changed.
     */
    projectTrusted(): boolean {
        this.compactPointMoved();
        if (this.init.trusted) return false;
        this.init.trusted = true;
        this.reloadSettings();
        this.customCommands = loadCustomCommands(this.cwd, true);
        this.skills = loadSkills(this.cwd, true);
        return true;
    }

    /** Plugins that are on but not installed (a project's), or that have problems. */
    private pluginNotices() {
        if (!this.settings.enabledPlugins) return;
        const { plugins, missing } = pluginsFor(this.settings.enabledPlugins);
        if (missing.length) this.notice(`Settings turn on plugin${missing.length === 1 ? "" : "s"} that ${missing.length === 1 ? "isn't" : "aren't"} installed: ${missing.join(", ")}. Install with /plugin install <name>.`, "info");
        const broken = plugins.filter((p) => p.errors.length);
        if (broken.length) this.notice(`Plugin${broken.length === 1 ? "" : "s"} with problems: ${broken.map((p) => p.name).join(", ")}. Run /plugin to see them.`, "warn");
    }

    reloadSettings() {
        const reviewer = this.settings.reviewModel;
        this.settings = loadSettings(this.cwd, { trusted: this.init.trusted });
        // Another reviewer's verdicts don't stand for the one now chosen.
        if (this.settings.reviewModel !== reviewer) this.classifier.clearCache();
        this.applyCliRules();
    }

    // -----------------------------------------------------------------------
    // Lifecycle

    async run(): Promise<void> {
        const done = new Promise<void>((r) => (this.exitResolve = r));
        this.screen.start(
            (k) => this.keyboard.onKey(k),
            () => this.renderLive(),
        );
        const restore = () => this.screen.stop();
        process.on("exit", restore);
        // stderr would scribble over the screen.
        onConfigWarning((msg) => this.notice(msg, "warn"));
        this.keyboard.keys.watch((km, status) => this.keyboard.reportKeybindings(km, status));
        for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => void this.exit(0, { signal: true }));

        this.customCommands = loadCustomCommands(this.cwd, this.init.trusted);
        this.skills = loadSkills(this.cwd, this.init.trusted);
        this.printWelcome();
        for (const n of this.init.startupNotes) this.notice(n, "warn");
        if (this.keyboard.keys.keymap.issues.length) this.keyboard.reportKeybindings(this.keyboard.keys.keymap, "start");

        this.mcp.load();
        const approvals = this.mcp.needsApproval();
        if (approvals.length) this.notice(`This project's .mcp.json defines ${approvals.length} MCP server${approvals.length === 1 ? "" : "s"} (${approvals.map((s) => s.name).join(", ")}). Run /mcp to review and enable them.`, "info");
        this.mcpStarting = this.mcp.startAll().catch(() => undefined);
        this.pluginNotices();

        if (this.init.resumeFile) this.resume(this.init.resumeFile);
        else this.session = Session.create(this.cwd);
        this.bindBackground();
        this.schedules.restore();
        this.goals.bindGoal();
        if (this.init.fastMode !== undefined) this.session.setFastMode(this.init.fastMode);
        // The plugins' own wait for the model: on Claude Code, it runs them itself.
        const source = this.init.resumeFile ? "resume" : "startup";
        void this.sessionHook("SessionStart", { source }, undefined, withoutPluginHooks(this.settings));

        await this.trackSwitch(this.initModel());
        if (!loadsPluginsNatively(this.model?.provider)) void this.sessionHook("SessionStart", { source }, undefined, onlyPluginHooks(this.settings));
        if (this.init.fastMode && !this.model?.supportsFastMode) {
            this.session.setFastMode(false);
            this.notice("Fast mode is not available for this model/backend; using standard speed.", "warn");
        }
        this.renderLive();

        if (this.init.resumePicker) await this.command("/resume");
        if (this.init.initialPrompt) void this.submitText(this.init.initialPrompt);
        await done;
    }

    /** `signal`: nobody may be at the keyboard, so nothing on the way out asks. */
    async exit(code = 0, o: { signal?: boolean } = {}) {
        // A signal while the worktree question is up still ends it (the worktree is kept).
        if (this.exiting || (this.leaving && !o.signal)) return;
        // The worktree's fate is asked about while the prompt is still up; nothing is removed yet.
        let finishWorktree: (() => Promise<string[]>) | undefined;
        // Cut short (a signal, or Ctrl+C while it was being checked): kept, and said so.
        if (this.init.worktree && this.leaving) finishWorktree = async () => this.init.worktree!.kept();
        if (this.init.worktree && !this.leaving) {
            this.leaving = true;
            this.abort?.abort();
            this.line.say("Checking the worktree… Ctrl+C keeps it and exits now");
            this.renderLive();
            const ask: WorktreeAsk | undefined = o.signal || !this.screen.interactive ? undefined : async (q) => {
                this.line.unsay();
                return (await this.requests.showDialog(new SelectDialog({ ...q, numbers: true }))) as "keep" | "remove" | undefined;
            };
            try {
                finishWorktree = await this.init.worktree.decide(ask);
            } catch (e) {
                finishWorktree = async () => [theme.error(`Couldn't check the worktree, so it's kept: ${redact((e as Error).message)}`)];
            }
            // A signal finished the exit meanwhile.
            if (this.exiting) return;
        }
        this.exiting = true;
        this.schedules.dispose();
        this.goals.goal?.dispose();
        this.idleCompact.disarm();
        this.abort?.abort();
        this.requests.signIns.dispose();
        this.requests.dropSignIns();
        stopWatchers(this.toolState);
        this.toolState.wakes?.dispose();
        if (this.backgroundTimer) clearInterval(this.backgroundTimer);
        this.backgroundTimer = undefined;
        const disposed = this.agent?.dispose();
        for (const d of [...this.requests.dialogs, ...this.requests.dialogQueue]) d.cancel();
        this.stopTicker();
        this.keyboard.keys.close();
        this.screen.setLive([]);
        const hint = this.session?.messages.length && this.session.persisted ? theme.muted(`Resume this session with: ${this.init.worktree?.resume ?? APP_NAME} --resume ${this.session.meta.id}`) : "";
        if (this.session?.cost || this.session?.costUnknown) this.screen.print(theme.muted(`Total cost: ${formatCost(this.session.cost, this.session.costUnknown)}${this.session.costUnknown ? " (no price known for some of the models used)" : ""}`));
        if (hint) this.screen.print(hint);
        this.screen.flushNow();
        // SessionEnd hooks get at most 5 seconds; the last turn's closing snapshot, which goes on after the turn, as long.
        const ended = this.sessionHook("SessionEnd", { reason: "exit" }, AbortSignal.timeout(5000));
        await Promise.all([ended, disposed, this.agent?.turnSnapshots?.stop(), killAllShells({ state: this.toolState }), this.toolState.lsp?.dispose(), this.toolState.browser?.dispose(),this.toolState.simulator?.dispose(), this.toolState.computer?.dispose(), Promise.race([this.mcp.closeAll(), new Promise((r) => setTimeout(r, 1500))])]);
        if (finishWorktree) {
            for (const line of await finishWorktree().catch((e: Error) => [theme.error(`Couldn't remove the worktree: ${redact(e.message)}`)])) this.screen.print(line);
            this.screen.flushNow();
        }
        // A turn that hasn't stopped by now: how it ended, and what an agent CLI was answered meanwhile.
        await this.agent?.noteStopped();
        this.screen.stop();
        this.exitResolve?.();
        process.exit(code);
    }

    printWelcome() {
        const lines = [
            `${theme.accent("✻")} Welcome to ${bold(APP_TITLE)} ${theme.muted(`v${APP_VERSION}`)}`,
            "",
            theme.muted(`  /help for help · /model to switch models · /login to add an API key`),
            "",
            theme.muted(`  cwd: ${displayPath(this.cwd, process.env.HOME ?? "/")}`),
            ...(this.init.worktree ? [theme.muted(`  ${this.init.worktree.line}`)] : []),
        ];
        this.screen.print((cols) => {
            const inner = Math.min(cols, 90) - 5;
            const out = [theme.accent("╭" + "─".repeat(inner + 2) + "╮")];
            for (const l of lines) out.push(theme.accent("│") + " " + padEnd(truncate(l, inner), inner) + " " + theme.accent("│"));
            out.push(theme.accent("╰" + "─".repeat(inner + 2) + "╯"));
            return out;
        });
    }

    // -----------------------------------------------------------------------
    // Model

    trackSwitch<T>(p: Promise<T>): Promise<T> {
        const tracked = p.finally(() => {
            if (this.switching === tracked) this.switching = undefined;
        });
        this.switching = tracked;
        return tracked;
    }

    private async initModel() {
        try {
            await this.pickStartupModel();
        } finally {
            this.modelReady = true;
        }
    }

    private async pickStartupModel() {
        // --model, then a resumed session's own model, then the saved default.
        const candidates = [this.init.modelRef, this.resumedModel, this.settings.model ?? this.init.fallbackModel].filter((r): r is string => Boolean(r && parseModelRef(r)));
        // The resumed session's model, else the saved default, when it couldn't be used: said once, by name.
        let missed: string | undefined;
        const tell = async () => {
            if (!missed || !this.model) return;
            const why = (await unavailableReason(missed)) ?? (missed === this.resumedModel ? "The model this session used isn't available" : "The default model isn't available");
            this.notice(fallbackNotice(why, this.model), "warn");
        };
        for (const ref of new Set(candidates)) {
            // An explicit --model should say why it can't be used.
            const ok = await this.setModel(ref, { quiet: ref !== this.init.modelRef, persist: false });
            if (ok) {
                await tell();
                this.printModelLine();
                void this.refreshListings();
                return;
            }
            if (ref !== this.init.modelRef) missed ??= ref;
        }
        this.listings = cachedListings();
        let pick = defaultModelFrom(this.listings);
        if (!pick) {
            // Includes local servers (Ollama, LM Studio), which are probed with a short timeout.
            this.activity.say("Loading model list");
            this.renderLive();
            this.listings = await listAllModels().catch(() => []);
            this.activity.say();
            pick = defaultModelFrom(this.listings);
        } else void this.refreshListings();
        if (pick && (await this.setModel(modelRef(pick), { quiet: true, persist: false }))) {
            await tell();
            this.printModelLine();
            return;
        }
        const providers = await configuredProviders();
        if (providers.some((p) => !p.local)) {
            this.screen.print(["", `${theme.warning("!")} No model is selected and none could be listed. Pick one with ${bold("/model")} or start with ${bold("--model provider:model")}.`]);
            return;
        }
        // An agent CLI already on this machine can be used with the user's own plan or sign-in.
        const clis = AGENT_CLIS.filter((d) => findCli(d.id, d.cli)).map((d) => d.id);
        if (clis.length) {
            this.screen.print(["", `${theme.warning("!")} No model is set up yet.`]);
            const choice = (await this.requests.showDialog(
                new SelectDialog<string>({
                    title: "How do you want to connect a model?",
                    items: [
                        ...clis.map((id) =>
                            id === "codex"
                                ? { label: "Use my ChatGPT plan", value: "/login codex", description: "through your installed Codex CLI" }
                                : id === "claude-code"
                                  ? { label: "Use my Claude subscription", value: "/login claude-code", description: "through your installed Claude Code" }
                                  : { label: `Use ${agentCli(id)!.name}`, value: `/login ${id}`, description: `through your installed ${agentCli(id)!.name}` },
                        ),
                        { label: "Paste an API key", value: "/login", description: `stored in ${await storageDescription()}` },
                    ],
                    numbers: true,
                }),
            )) as string | undefined;
            if (choice) await this.command(choice);
            return;
        }
        this.screen.print(["", `${theme.warning("!")} No API key configured yet. Let's add one; it will be stored in ${await storageDescription()}.`]);
        await this.command("/login");
    }

    private printModelLine() {
        if (!this.model) return;
        const p = getProvider(this.model.provider);
        this.screen.print(theme.muted(`  model: ${this.model.name ?? this.model.id} ${dim(`(${modelRef(this.model)} via ${p?.name ?? this.model.provider})`)} · mode: ${MODE_INFO[this.mode].label}`));
    }

    async refreshListings(force = false): Promise<ProviderListing[]> {
        this.listings = await listAllModels({ refresh: force }).catch(() => this.listings);
        // fill in details for the current model if it was guessed
        if (this.model) {
            const m = this.listings.find((l) => l.provider.id === this.model!.provider)?.models.find((x) => x.id === this.model!.id);
            if (m) {
                this.model = this.agent?.modelDetails(m) ?? m;
            }
        }
        return this.listings;
    }

    /** Between turns, as model changes are. */
    readonly accountChange = new AccountChange(this, {
        release: (provider) => this.hold.releaseForAccount(provider),
        dropAdopts: (provider) => this.wakeTurns.dropFrom(provider),
        switched: (to, line) => {
            this.windowSeen();
            this.notice(line?.notice.text ?? `Using ${to.name} · ${to.account.name}.`);
            // Only said here, in the terminal, which has no picker to say it.
            const catalog = catalogNote(to.provider, to.account, to.name);
            if (catalog) this.notice(catalog);
            this.renderLive();
        },
        stopped: (name, tasks) => {
            this.notice(`${name} was restarted for the account change, which stopped:\n${tasks.map((t) => `· ${t.label}`).join("\n")}`, "warn");
            this.renderLive();
        },
    });

    setAccount(provider: string, id: string): Promise<void> {
        return this.accountChange.to(provider, id);
    }

    /** Switch the active model. Returns false if the provider isn't usable. */
    async setModel(ref: string, opts: { quiet?: boolean; persist?: boolean } = {}): Promise<boolean> {
        const parsed = parseModelRef(ref);
        if (!parsed) {
            this.notice(`Model must be "provider:model", e.g. anthropic:claude-opus-5-5`, "error");
            return false;
        }
        const def = getProvider(parsed.provider);
        if (!def) {
            this.notice(`Unknown provider "${parsed.provider}". See /providers.`, "error");
            return false;
        }
        let client: ProviderClient;
        try {
            client = await clientFor(parsed.provider);
        } catch (e) {
            if (!opts.quiet) this.notice((e as Error).message, "error");
            return false;
        }
        let info = this.listings.find((l) => l.provider.id === parsed.provider)?.models.find((m) => m.id === parsed.id) ?? resolveModelInfo(ref);
        if (!info) return false;
        if (!info.contextWindow && def.kind !== "anthropic") info = (await lookupModel(ref).catch(() => undefined)) ?? info;
        const prev = this.model;
        this.model = info;
        this.client = client;
        this.schedules.cancelLimitResume("model");
        // A CLI's own goal stays with that CLI: another provider doesn't carry it on, and it pauses there (#412). The
        // pause goes on while the agent takes the new model, never with the agent still on the CLI's (waited on below).
        const leaving = this.goals.native.switched(this.agent?.model.provider, info);
        this.goals.dropLoopGoal();
        this.updateHelpers();
        if (!this.agent) this.makeAgent();
        else {
            this.model = info = this.agent.setModel(info, client);
            this.agent.searchesNatively(this.nativeSearch());
            if (prev) this.agent.noteModelChange(modelRef(prev), info);
        }
        await leaving;
        if (opts.persist) {
            const { updateSettings } = await import("../config/settings");
            try {
                updateSettings("user", this.cwd, (s) => (s.model = ref));
                this.settings.model = ref;
            } catch (e) {
                this.notice(`Switched for this session only. ${redact((e as Error).message)}`, "warn");
            }
        }
        if (!opts.quiet) this.screen.print(["", `${theme.success("✔")} Model set to ${bold(info.name ?? info.id)} ${theme.muted(`(${ref})`)}`]);
        // A CLI whose account this session used was removed (#410): asked for now; what's held waits for it.
        const gone = this.hold.removedAccount();
        const held = this.hold.heldForAccount;
        if (gone) {
            this.hold.heldFor(gone.provider);
            if (!opts.quiet) this.notice(`${removedAccountNote(getProvider(gone.provider)?.name ?? def.name, gone.id, false)} Use /account.`, "warn");
        } else if (held && !opts.quiet) {
            // The user picked a model that runs without that account: where they chose to run, so what was held for
            // an account goes there now, once each, in order (as on the desktop). Not on a model set without being
            // picked (quiet): they stay held.
            this.notice(`Sending ${held.drafts.length === 1 ? "the message" : `the ${held.drafts.length} messages`} held for an account to ${info.name ?? info.id}.`);
            this.hold.releaseHeld();
        }
        this.renderLive();
        return true;
    }

    /**
     * A provider's key changed (/login, /logout): the current client still
     * holds the old one. Rebuild it; with no key left, deselect the model.
     */
    async keyChanged(providerId: string) {
        // A key can change who reviews (Sonnet 5.5 once there's an Anthropic key).
        this.classifier.clearCache();
        if (!this.model || this.model.provider !== providerId) return;
        try {
            this.client = await clientFor(providerId);
            this.agent?.clientChanged(this.client);
        } catch {
            this.model = undefined;
            this.client = undefined;
            void this.agent?.dispose();
            this.agent = undefined;
        }
        this.updateHelpers();
        this.renderLive();
    }

    nativeSearch(): boolean {
        return searchesNatively(this.model?.provider, this.settings);
    }

    private updateHelpers() {
        this.classifier.setComplete(this.client ? (system, prompt, signal, opts) => this.oneShot.complete(system, prompt, signal, opts) : undefined);
    }

    tools(): Tool<any>[] {
        return [...builtinTools(this.model?.provider, this.settings, skillTool(this.skills)), ...CRON_TOOLS, ...SESSION_READ_TOOLS, ...(this.toolState.servers ? SERVER_TOOLS : []), ...this.mcp.tools()];
    }

    makeAgent() {
        if (!this.model || !this.client) return;
        // The window its CLI said was the earlier conversation's to know, on the account that one's on.
        if (this.agent) this.model = this.agent.listed;
        // Tasks the old one delegated stop with it.
        void this.agent?.dispose();
        this.agent = new Agent({
            session: this.session,
            trusted: () => this.init.trusted,
            skills: () => this.skills,
            model: this.model,
            client: this.client,
            settings: () => this.settings,
            approvedMcpServers: () => this.mcp.approvedServers(),
            checker: this.checker,
            classifier: this.classifier,
            tools: () => this.tools(),
            mode: { get: () => this.mode, set: (m) => this.setMode(m, { fromAgent: true }) },
            toolState: this.toolState,
            nativeWebSearch: this.nativeSearch(),
            listings: () => this.listings,
            maxTurns: this.init.maxTurns,
            appendSystemPrompt: this.init.appendSystemPrompt,
            host: {
                emit: (e) => this.transcript.onAgentEvent(e),
                askPermission: (req) => this.requests.askPermission(req),
                saveRules: (rules, scope) => {
                    try {
                        for (const r of rules) addPermissionRule(scope, this.cwd, "allow", r);
                    } catch (e) {
                        this.notice(`Allowed for this session only; the rule wasn't saved. ${redact((e as Error).message)}`, "warn");
                    }
                    this.reloadSettings();
                },
                ui: {
                    askQuestion: (q, opts, multi) => this.requests.askQuestion(q, opts, multi),
                    approvePlan: (plan) => this.requests.approvePlan(plan),
                    requestSecret: (name, purpose, signal) => this.requests.requestSecret(name, purpose, signal),
                    requestSignIn: (req, signal) => this.requests.requestSignIn(req, signal),
                    askSignIn: (req, then) => this.requests.signIns.ask(req, then),
                    confirm: (req, signal) => this.requests.confirm(req, signal),
                },
                drainQueued: (_record, admit) => this.queue.drainQueued(admit),
                unsteered: (steers) => this.queue.unsteered(steers.flatMap((s) => s.texts), steers.map((s) => s.id)),
                wake: (w) => this.wakeTurns.adopt(w),
                backgroundChanged: () => this.persistBackground(),
            },
            helpers: agentHelpers(() => this.settings, { complete: (s, p, sig) => this.oneShot.complete(s, p, sig), sample: this.oneShot.sample }),
        });
        if (this.session.model === undefined && this.model) this.session.setModel(modelRef(this.model));
    }

    /**
     * Bypass is reachable only through the launch flag or the user's own
     * settings file, never a project's (the same rule as at startup).
     */
    bypassAllowed(): boolean {
        return this.allowBypass || Boolean(loadScope("user", this.cwd).permissions?.allowBypass);
    }

    /** Returns false when the mode change was refused. */
    setMode(m: PermissionMode, opts: { fromAgent?: boolean } = {}): boolean {
        if (m === "bypassPermissions" && this.mode !== m && !this.bypassAllowed()) {
            this.notice("Bypass mode is off for this session. Start with --dangerously-skip-permissions (or set permissions.allowBypass in user settings) to enable it.", "error");
            return false;
        }
        const from = this.mode;
        this.mode = m;
        if (!opts.fromAgent && this.agent) this.agent.noteModeChange(from, m);
        this.renderLive();
        return true;
    }

    /** Another conversation doesn't get the last one's browser tabs or app windows: the tabs close, and it looks for itself. */
    private leaveBrowser() {
        this.toolState.computer?.dispose();
        this.toolState.computer = undefined;
        const browser = this.toolState.browser;
        this.toolState.browser = undefined;
        void browser?.dispose().catch(() => undefined);
    }

    newSession() {
        const prev = this.session;
        this.hold.leaveHeld();
        this.leaveBackground();
        this.session = Session.create(this.cwd);
        prev.release();
        this.bindBackground();
        this.requests.dropSignIns();
        stopWatchers(this.toolState);
        this.toolState.wakes?.clear();
        this.toolState.fileState.clear();
        this.toolState.todos = [];
        this.toolState.secrets?.clear();
        this.leaveBrowser();
        this.checker.resetSession();
        this.makeAgent();
        this.schedules.switchSession();
        this.goals.bindGoal();
        this.sessionSwitched(prev, "clear");
    }

    /** Switch to a saved session (/resume), or to one just opened (a fork). */
    resume(from: string | Session) {
        const prev = this.session;
        let next: Session;
        try {
            next = typeof from === "string" ? Session.load(from) : from;
        } catch (e) {
            this.notice(`Could not resume: ${(e as Error).message}`, "error");
            // Stay in the current conversation; at startup there's none yet.
            if (!prev) this.session = Session.create(this.cwd);
            return;
        }
        if (prev) this.hold.leaveHeld();
        this.session = next;
        if (prev) this.leaveBackground(prev);
        prev?.release();
        this.bindBackground();
        this.requests.dropSignIns();
        stopWatchers(this.toolState);
        this.toolState.wakes?.clear();
        resetToolState(this.toolState, this.session.messages);
        this.toolState.secrets?.clear();
        this.leaveBrowser();
        this.checker.resetSession();
        if (this.agent) this.makeAgent();
        this.transcript.replayTranscript();
        this.queue.restoreSavedQueue();
        this.goals.bindGoal();
        // At startup, run() fires SessionStart (and restores its schedules).
        if (prev) {
            this.schedules.switchSession();
            this.sessionSwitched(prev, "resume");
        }
    }

    /**
     * The session's background list (src/agent/background.ts), from its log: what ran when Cavvy last quit on
     * it is said once here, and to the agent with the next prompt.
     */
    private bindBackground() {
        if (this.toolState.background && this.boundBackground === this.session) return;
        this.boundBackground = this.session;
        this.wakeTurns.clear();
        this.toolState.background = new SessionBackground(this.session, Date.now, this.toolState.shells);
        this.toolState.background.onChange(() => this.persistBackground());
        const lost = this.toolState.background.shown().filter((t) => t.lost);
        if (lost.length) this.notice(`${lost.length === 1 ? "This background task" : `These ${lost.length} background tasks`} stopped when Cavvy quit: ${lost.map((t) => describeTask(t)).join("; ")}.`, "warn");
    }

    private boundBackground?: Session;

    /** Leaving the session (/new, /resume): its list as it is now goes to its log, and the shells that run on aren't its any more. */
    private leaveBackground(session = this.session) {
        if (!this.toolState.background || this.boundBackground !== session) return;
        this.persistBackground();
        leaveShells(session, this.toolState.shells);
        // The Agent is replaced next (makeAgent), and the tasks it delegated stop with it.
        if (this.agent && this.model && this.client) leaveDelegated(session, this.agent.delegatedTasks);
    }

    /** While a shell runs: looks at the background list now and then, so one that ends while idle is kept and said. */
    private backgroundTimer?: ReturnType<typeof setInterval>;

    /** Keep the background list in the session log (what started, what ended), and say what ended on its own. */
    persistBackground() {
        const shellsRunning = [...this.toolState.shells.values()].some((s) => s.exitCode === null);
        if (shellsRunning && !this.backgroundTimer && !this.exiting) {
            this.backgroundTimer = setInterval(() => this.persistBackground(), backgroundPoll.ms);
            this.backgroundTimer.unref?.();
        } else if (!shellsRunning && this.backgroundTimer) {
            clearInterval(this.backgroundTimer);
            this.backgroundTimer = undefined;
        }
        const delegated = this.agent?.delegatedTasks;
        // The computer stays awake while it works, or a task it delegated does (src/agent/keep-awake.ts).
        keepAwake.set(this, !this.exiting && (this.busy || Boolean(delegated?.some((t) => t.status === "running"))));
        const ended = this.toolState.background?.sync({ delegated, shells: this.toolState.shells }) ?? [];
        // A delegated task's end is said by the turn it wakes the agent for, unless the user stopped the session: it waits
        // for their next message then. None with the agentCli.liveSessions kill switch off, as before.
        if (this.settings.agentCli?.liveSessions === false) return;
        for (const t of ended) if (this.toolState.wakes?.isPaused || !delegated?.some((d) => d.id === t.id)) this.notice(redact(endedText(t)), t.status === "failed" ? "warn" : "info");
    }

    /** /clear or /resume: SessionEnd for the old session, then SessionStart for the new one. */
    private sessionSwitched(prev: Session, how: "clear" | "resume") {
        const id = this.session.meta.id;
        const session = this.session;
        const switched = this.sessionHook("SessionEnd", { session_id: prev.meta.id, reason: how }).then(() => (this.session === session ? this.sessionHook("SessionStart", { session_id: id, source: how }) : undefined));
        // A prompt sent while SessionEnd still runs waits for SessionStart's context too.
        session.waitsForHooks(switched);
    }

    /** SessionStart and SessionEnd hooks only inform: they run in the background, and problems show as notices. */
    private async sessionHook(event: HookEvent, payload: Record<string, unknown>, signal?: AbortSignal, settings = sessionHookSettings(this.settings, this.model?.provider)): Promise<void> {
        // SessionStart also loads memory files (InstructionsLoaded) and keeps its context for the first prompt.
        if (event === "SessionStart") {
            const warn = (msg: string, level: "info" | "warn" = "warn") => this.notice(msg, level);
            return sessionStartHooks(settings, this.session, String(payload.source), this.toolState.cwd, warn, sessionHookServices({ session: () => this.session, warn, complete: this.client ? (s, p, sig) => this.oneShot.complete(s, p, sig) : undefined, mcpTools: () => this.mcp.tools(), mcpReady: () => Promise.race([this.mcpStarting, Bun.sleep(MCP_START_WAIT_MS)]) }));
        }
        await fireHooks(settings, event, { session_id: this.session?.meta.id, ...payload }, this.toolState.cwd, (msg, level = "warn") => this.notice(msg, level), signal);
    }

    // -----------------------------------------------------------------------
    // Output helpers

    /** Lines, or a function of the terminal width (so it's laid out again after a resize). */
    print(lines: Printable) {
        this.screen.print(lines);
    }

    notice(msg: string, level: "info" | "warn" | "error" = "info") {
        const color = level === "error" ? theme.error : level === "warn" ? theme.warning : theme.muted;
        this.screen.print((cols) => msg.split("\n").flatMap((line) => wrapLine(line, cols - 6)).map((l, i) => (i === 0 ? `  ⎿  ` : "     ") + color(l)));
    }

    // -----------------------------------------------------------------------
    // Input

    interrupt() {
        if (!this.busy) return;
        // Stopped by the user: what watches wake it again only once they send something.
        this.toolState.wakes?.pause();
        this.abort?.abort();
        for (const d of [...this.requests.dialogs, ...this.requests.dialogQueue]) d.cancel();
        this.activity.say("Interrupting");
    }

    // -----------------------------------------------------------------------
    // Submitting

    /** `opposite`: the steer-or-queue key (Tab) while working, the other of steer and queue for this message. */
    async submit(opposite = false) {
        if (this.composer.pendingSubmit) {
            this.line.say("Still preparing images for the last prompt (esc cancels it)", 2000);
            return;
        }
        const mode = this.line.mode;
        const text = this.editor.value();
        if (!text.trim()) return;
        // Taken out of the editor now: whatever is typed while images finish is the next prompt.
        const draft = mode === "prompt" ? this.editor.capture() : undefined;
        const refuses = draft?.attachments.size ? commandRefusesImages(this, text) : undefined;
        if (refuses) {
            this.notice(`/${refuses} can't take images, so it wasn't run. Remove the images to run it.`, "warn");
            return;
        }
        const pending = mode === "prompt" ? this.editor.pendingImages() : [];
        const histEntry = this.line.mark + text;
        this.editor.pushHistory(histEntry, draft);
        appendPromptHistory(this.cwd, histEntry);
        this.editor.clear();
        this.line.to("prompt");
        this.line.closeHelp();
        this.renderLive();
        if (mode === "bash") return this.runBashMode(text);
        if (mode === "memory") return this.addMemory(text);
        if (pending.length) {
            if (!(await this.composer.settleImages(draft!, pending))) return;
            // Images that never came leave nothing to send when they were all there was.
            if (!plainText(draft!.text).trim() && !imagesIn(draft!.text, draft!.attachments).length) return;
        }
        // The other way (tab): steer instead of queue, or the reverse; on a model that takes nothing mid-turn, queued either way.
        await this.submitText(draft ?? text, opposite ? (this.backendSteers() ? otherFollowUp(this.followUp()) : "queue") : undefined);
    }

    /** What a message sent while a turn runs does, unless the key says otherwise: queued on a model that can't be steered. */
    followUp(): FollowUp {
        return this.backendSteers() ? followUpDefault(this.settings.followUpBehavior) : "queue";
    }

    /** Whether the session's model takes a message while its turn runs (an agent CLI may not: then each waits for the turn's end). */
    backendSteers(): boolean {
        return steersMidTurn(this.model?.provider ?? "");
    }

    /** One the running turn can take now: a message it can steer with, on a model that takes one mid-turn. */
    joins(d: Draft): boolean {
        return steers(d) && this.backendSteers();
    }

    /** A prompt, or a draft with images, as typed: a command, queued while busy, or a turn. `followUp`: what it does if a turn is running (default: the setting). */
    /** `drained`: one of the messages released for an account (releaseHeld), whose reservation this is. */
    async submitText(input: string | Draft, followUp?: FollowUp, drained = false) {
        const draft: Draft = typeof input === "string" ? { text: input, attachments: new Map() } : input;
        const text = plainText(draft.text);
        if (this.switching) await this.switching.catch(() => undefined);
        if (text.startsWith("/") && !text.startsWith("//")) {
            const handled = await this.command(text, draft);
            if (handled) return;
        }
        // Messages released for an account go first (releaseHeld): this waits behind them.
        if (this.busy || (this.hold.waiting && !drained)) {
            // No turn runs yet (only released ones wait to start): it waits its turn rather than steer theirs.
            const q: QueuedDraft = { ...draft, mode: this.busy ? (followUp ?? this.followUp()) : "queue" };
            this.queue.add(q);
            this.queue.queueUpdated();
            if (q.mode === "steer" && this.joins(q)) {
                this.toolState.wakes?.resume();
                this.agent?.queueChanged?.();
            }
            // Back before an idle compaction is done: it stops, and this runs on the cache that's still warm.
            if (this.idleCompacting) this.abort?.abort();
            return;
        }
        await this.startTurn(text, { draft });
    }

    /** `draft` carries the images typed with the prompt (or with the command that built it). */
    /** `mentionsIn`: the part of `text` the user wrote, whose @mentions attach files and MCP resources (a skill's or an MCP prompt's text is sent as written). */
    /** `extra`: parts that go with the prompt as they are (an MCP prompt's images). */
    /** `goal`: a turn the goal started (src/agent/goal.ts). */
    /** `adopt`: a wake turn its agent CLI started by itself (WakeTurns): nothing is sent, the turn takes its events. */
    async startTurn(text: string, opts: { display?: string; kind?: "prompt" | "command" | "wake"; draft?: Draft; extra?: UserContent[]; mentionsIn?: string; wakes?: Wake[]; goal?: boolean; adopt?: BackendWake } = {}) {
        if (!this.agent) {
            this.notice("No model is selected. Pick one with /model (or add an API key with /login).", "error");
            return;
        }
        // The session's CLI account was removed (#410): nothing is stored or sent. The user's message waits for an
        // account (it's the prompt, or a command that built it); a watch's events go back in their queue.
        const gone = opts.adopt ? undefined : this.hold.needsAccount();
        if (gone) {
            if (opts.wakes) return void this.toolState.wakes?.requeue(opts.wakes);
            if (!opts.goal && !this.scheduledTurn && opts.kind !== "wake") return this.hold.holdForAccount(gone, opts.draft ?? { text: opts.kind === "command" ? (opts.display ?? text) : text, attachments: new Map() });
            return this.notice(`${removedAccountNote(getProvider(gone.provider)?.name ?? gone.provider, gone.id, false)} Use /account.`, "warn");
        }
        // The user's own turn overtakes a pending goal check, and a paused goal picks up after it. A scheduled prompt
        // leaves a paused goal paused; the resume after a usage limit is the exception, as in Claude Code.
        // A watch's events don't either: they aren't the user's.
        if (!opts.goal && opts.kind !== "wake" && this.scheduledTurn !== true) this.goals.goal?.userTurn();
        const goal = this.goals.goal;
        const from = this.session.messageCount;
        // Busy from here on, so prompts typed while MCP servers finish connecting queue up.
        const agent = this.agent;
        this.busy = true;
        // The computer stays awake while it works (src/agent/keep-awake.ts).
        keepAwake.set(this, true);
        // Busy now: what's sent waits behind this turn, and the rest released for an account follows it.
        this.hold.taken();
        this.idleCompact.disarm();
        // The user's own turn: a resume waiting for the usage limit isn't needed.
        if (!this.scheduledTurn) this.schedules.userSent();
        // What a stop held back may start turns again: this one is the user's.
        if (!this.scheduledTurn && opts.kind !== "wake") this.toolState.wakes?.resume();
        const scheduled = Boolean(this.scheduledTurn);
        this.scheduledTurn = false;
        const ac = (this.abort = new AbortController());
        this.activity.beginTurn();
        this.startTicker();
        let reason: TurnEndReason | undefined;
        try {
            if (opts.kind === "wake") this.transcript.printWake(opts.display ?? "");
            else this.transcript.printUser(opts.display ?? text);
            const images = opts.draft ? imagesIn(opts.draft.text, opts.draft.attachments) : [];
            if (images.length) this.screen.print((cols) => wrapLine(theme.subtle(`  ⎿  ${images.map((im, i) => `Image ${i + 1}: ${im.name} (${formatBytes(im.bytes)})`).join(", ")}`), cols - 2));
            // On an agent CLI too: it goes in the session's file, for a model Cavvy prompts itself that takes over later.
            if (!this.session.meta.system) await this.freezeSystemPrompt(ac.signal);
            if (ac.signal.aborted) {
                // Nothing was sent: events go back in their queue; a message back in the prompt rather than dropped.
                if (opts.wakes) this.toolState.wakes?.requeue(opts.wakes);
                // The CLI's own turn goes on without it: nothing is put back.
                else if (!opts.adopt) {
                    this.screen.print(theme.error(`  ⎿  Interrupted before sending; your message is back in the prompt.`));
                    this.queue.putFirst([{ ...(opts.draft ?? { text: opts.kind === "command" ? (opts.display ?? text) : text, attachments: new Map() }), mode: "queue" }]);
                }
            } else {
                const parts = await promptParts(
                    text,
                    { kind: opts.kind, mentionsIn: opts.mentionsIn, skills: this.skills, provider: agent.model.provider },
                    { state: this.toolState, roots: [this.cwd, ...(this.settings.permissions?.additionalDirectories ?? [])], checker: this.checker, mcp: this.mcp, asker: this.requests.mcpAsker(), signal: ac.signal, prepare: this.composer.imagePrep },
                    (message, level) => this.notice(message, level),
                );
                parts.push(...images.map((im) => im.part), ...(opts.extra ?? []));
                // Typed as a command, and not taken by one of Cavvy's (runCommand): the agent CLI runs it.
                const cliCommand = (opts.kind ?? "prompt") === "prompt" && text.startsWith("/") && isAgentBackend(this.client) && slashCommand(text) !== undefined;
                reason = await agent.run(parts, { signal: ac.signal, display: opts.display ?? text, kind: opts.kind, ...(cliCommand ? { cliCommand: true } : {}), ...(opts.adopt ? { adopt: opts.adopt } : {}) });
            }
        } catch (e) {
            this.notice(`Unexpected error: ${redact((e as Error).message)}`, "error");
            reason = "error";
        } finally {
            this.busy = false;
            this.persistBackground();
            this.queue.allowTakeBack();
            this.abort = undefined;
            this.stopTicker();
            this.transcript.active.clear();
            this.transcript.detached.clear();
            this.activity.say();
            this.renderLive();
        }
        // While a goal keeps going its turns don't each notify: the goal says when it stops (GoalHost.alert).
        if (reason && !(goal?.active && goal.view()?.state !== "paused")) void this.notifier.turnEnded(reason, this.activity.elapsed());
        if (reason) this.schedules.turnEnded(reason, agent.limitStop);
        this.requests.signInOffer.turnEnded(reason, agent, !scheduled && opts.kind !== "wake");
        if (ac.signal.aborted) {
            if (goal === this.goals.goal) void goal?.afterTurn("aborted", from, Boolean(opts.goal));
            this.queue.returnQueued();
            // The /goal clear or pause that stopped the turn: now the CLI gets it.
            const after = this.goals.afterStop;
            this.goals.afterStop = undefined;
            if (after) return void (await this.submitText(after));
            // A turn its agent CLI started by itself runs whatever the user stopped: it's taken now.
            if (this.wakeTurns.adopting) this.wakeTurns.wake();
            return this.schedules.poke();
        }
        const next = this.queue.nextQueued();
        if (next === undefined) {
            // Nothing the user typed is waiting: the goal decides whether another turn starts; then a schedule, or
            // events a watch raised meanwhile, can have their turn.
            if (reason && goal === this.goals.goal) await goal?.afterTurn(reason, from, Boolean(opts.goal), this.activity.startedAt);
            if (this.wakeTurns.adopting) this.wakeTurns.wake();
            this.toolState.wakes?.poke();
            this.schedules.poke();
            // Nothing followed it: from here the conversation is idle.
            if (!this.busy) this.idleCompact.arm();
            return;
        }
        this.queue.next();
        this.queue.queueUpdated();
        await this.submitText(next);
    }

    /** A saved message into the editor at the cursor: its text, with each image where its label was. */
    fillEditor(q: StoredQueued) {
        const e = this.editor;
        const images = (q.attachments ?? []).filter((a): a is ImagePart => a.type === "image");
        let n = 0;
        // Each [Image #k] label gets its image again, in order (the editor numbers them afresh).
        const attach = (image: ImagePart) => e.attachImage({ name: `image ${++n}`, bytes: Math.floor((image.data.length * 3) / 4), part: image });
        for (const piece of q.text.split(/(\[Image #\d+\])/)) {
            const image = /^\[Image #\d+\]$/.test(piece) ? images[n] : undefined;
            if (image) attach(image);
            else if (piece) e.insert(piece);
        }
        // The app keeps a message's images beside its text, with no labels in it: they go after the text.
        for (const image of images.slice(n)) {
            if (e.text && !/\s$/.test(e.text)) e.insert(" ");
            attach(image);
        }
    }

    /**
     * A long conversation left idle compacts before its prompt cache expires.
     * Esc cancels it; so does sending a message, which then runs at once.
     */
    private async compactIdle() {
        const agent = this.agent;
        if (!agent || this.busy) return;
        this.idleCompacting = true;
        let done!: () => void;
        this.idleDone = new Promise<void>((r) => (done = r));
        try {
            await this.runTask("Compacting while idle", (signal) => agent.context.compact({ auto: true, idle: true, signal }), {
                failed: (message) => this.notice(`Couldn't compact while idle: ${message}. The conversation is unchanged.`, "warn"),
                // Cancelled by a message sent meanwhile: that message runs rather than coming back to the prompt.
                cancelled: () => (this.queue.queued.length || this.idleYielding ? false : undefined),
            });
        } finally {
            this.idleCompacting = false;
            this.idleYielding = false;
            done();
        }
    }

    /** Run a non-chat task (like /compact) with the spinner and esc-to-cancel. */
    async runTask<T>(
        verb: string,
        fn: (signal: AbortSignal) => Promise<T>,
        o: {
            /** Says it failed its own way. */
            failed?: (message: string) => void;
            /** Cancelled: false runs what was queued meanwhile rather than handing it back (and says nothing). */
            cancelled?: () => false | undefined;
        } = {},
    ): Promise<T | undefined> {
        if (this.busy) {
            this.notice("Wait for the current response to finish, or press esc to interrupt it.", "warn");
            return undefined;
        }
        this.busy = true;
        this.idleCompact.disarm();
        const ac = (this.abort = new AbortController());
        this.activity.beginTask(verb);
        this.startTicker();
        /** Cancelled, but what was queued meanwhile runs rather than coming back to the prompt. */
        let carryOn = false;
        try {
            return await fn(ac.signal);
        } catch (e) {
            if (!ac.signal.aborted) (o.failed ?? ((m) => this.notice(m, "error")))(redact((e as Error).message));
            else if (o.cancelled?.() === false) carryOn = true;
            else this.notice("Cancelled", "warn");
            return undefined;
        } finally {
            this.busy = false;
            this.queue.allowTakeBack();
            this.abort = undefined;
            this.stopTicker();
            this.transcript.active.clear();
            this.transcript.detached.clear();
            this.renderLive();
            // A task that ended meanwhile: nothing keeps the computer awake now.
            this.persistBackground();
            this.afterTask(ac.signal.aborted && !carryOn);
        }
    }

    /** Messages typed during a task run next; after a cancel they go back to the prompt. */
    private afterTask(cancelled: boolean) {
        if (!this.queue.queued.length) {
            this.toolState.wakes?.poke();
            // After the caller (a command like /compact) has finished, as below.
            setTimeout(() => this.schedules.poke(), 0);
            return;
        }
        if (cancelled) return this.queue.returnQueued();
        const next = this.queue.next()!;
        this.queue.queueUpdated();
        // After the caller (a command like /compact) has finished.
        setTimeout(() => void this.submitText(next), 0);
    }

    private async freezeSystemPrompt(signal: AbortSignal) {
        const waiting = () => {
            this.activity.say("Connecting MCP servers");
            this.renderLive();
        };
        const system = await firstSystemPrompt({ cwd: this.cwd, model: this.model!, mcp: this.mcp, signal, waiting });
        this.activity.say();
        // --append-system-prompt isn't frozen in: the agent adds this run's to every request.
        if (system !== undefined) this.session.setSystem(system);
    }

    private async runBashMode(cmd: string) {
        await this.yieldIdleCompaction();
        if (this.busy) {
            this.notice("Still working on the last request; press esc to interrupt it, then run the command.", "warn");
            if (this.editor.isEmpty) {
                this.editor.set(cmd);
                this.line.to("bash");
            }
            return;
        }
        this.screen.print(["", theme.bashMode("! ") + cmd]);
        // The person's own command: work, as in the app (Session.worked).
        this.session.worked(Date.now(), true);
        // As a task: esc and ctrl+c stop it, and prompts typed meanwhile queue up.
        const res = await this.runTask("Running", (signal) => runShell({ command: cmd, cwd: this.toolState.cwd, timeoutMs: 120_000, signal, env: { ...childEnv(this.settings.env), [SESSION_VAR]: this.session.meta.id } }));
        this.session.worked(Date.now(), true);
        if (!res) return;
        const out = redact(res.output.replace(/\s+$/, ""));
        const note = res.aborted ? "\n(interrupted)" : res.timedOut ? "\n(stopped after 2 minutes)" : "";
        const maxLines = this.verbose ? 200 : 20;
        this.screen.print((cols) => resultLines((out || "(no output)") + note, cols, maxLines, (s) => s));
        if (res.newCwd && res.newCwd !== this.toolState.cwd) {
            const from = this.toolState.cwd;
            this.toolState.cwd = res.newCwd;
            void this.agent?.hooks.cwdChanged(from);
        }
        // Let the model see it next turn.
        const text = `<bash-input>${cmd}</bash-input>\n<bash-stdout>${out.slice(0, 20_000)}</bash-stdout>${res.exitCode ? `\n<bash-exit-code>${res.exitCode}</bash-exit-code>` : ""}`;
        this.agent?.addReminder(`The user ran a shell command themselves (output shown to them):\n${text}`);
        // Still idle after it: the conversation's cache is where the last turn left it.
        if (!this.busy && !this.queue.queued.length) this.idleCompact.arm();
    }

    private async addMemory(note: string) {
        type S = "project" | "local" | "user";
        const d = new SelectDialog<S>({
            title: "Where should this memory go?",
            header: [theme.muted(note)],
            items: [
                { label: "Project memory", value: "project", description: "CAVVY.md, checked in and shared with the team" },
                { label: "Project memory (local)", value: "local", description: "CAVVY.local.md, git-ignored, just for you" },
                { label: "User memory", value: "user", description: "~/.cavvy/CAVVY.md, all your projects" },
            ],
            color: theme.memoryMode,
        });
        const scope = (await this.requests.showDialog(d)) as S | undefined;
        if (!scope) return;
        const file = addMemoryNote(scope, this.cwd, note);
        this.screen.print(["", `${theme.memoryMode("#")} ${note}`, theme.muted(`  ⎿  Saved to ${displayPath(file, this.cwd)}`)]);
        this.agent?.addReminder(`The user added this to their memory file ${displayPath(file, this.cwd)}; follow it from now on:\n${note}`);
    }

    // -----------------------------------------------------------------------
    // Rendering

    startTicker() {
        this.stopTicker();
        this.ticker = setInterval(() => {
            this.frame++;
            this.renderLive();
        }, 120);
    }

    stopTicker() {
        if (this.ticker) clearInterval(this.ticker);
        this.ticker = undefined;
    }

    renderLive() {
        if (this.exiting) return;
        const cols = termCols();
        const rows = termRows();
        // The reply and running tools continue the output; the spinner, prompt and footer stay on the bottom rows.
        const { flow, status } = this.busy ? this.renderActivity(cols, rows) : { flow: [], status: [] };
        const goal = this.goals.goalLine(cols);
        if (goal) status.push(goal);
        const stashed = this.editor.stashes;
        if (stashed.length) {
            const key = this.keyboard.keys.label("chat:stash");
            const label = `  ⏷ stashed${key ? ` (${key})` : ""}: `;
            const more = stashed.length > 1 ? ` · +${stashed.length - 1} more (/stash)` : "";
            status.push(theme.muted(label + truncate(stashed[0]!, Math.max(8, cols - width(label) - width(more) - 2)) + more));
        }
        const lines = [...flow];
        if (status.length) lines.push("", ...status);
        lines.push("");
        const top = this.requests.dialogs[this.requests.dialogs.length - 1];
        if (top) lines.push(...top.render(cols, Math.max(8, rows - lines.length - 1)));
        else lines.push(...this.renderInput(cols));
        this.screen.setLive(lines, flow.length);
        // Back at the plain prompt (a turn ended, a dialog closed): what was shown meanwhile is gone,
        // so bring the output back down to the prompt.
        const idle = !this.busy && !this.requests.dialogs.length;
        if (idle && !this.wasIdle) this.screen.settle();
        this.wasIdle = idle;
    }

    /**
     * What's happening right now: the reply so far and each running tool
     * (`flow`), then the spinner, todos and queued messages (`status`). Each
     * part of `flow` has a blank line before it, like the finished output.
     */
    private renderActivity(cols: number, rows: number): { flow: string[]; status: string[] } {
        const out: string[] = [];
        const block = (lines: string[], attached = false) => {
            if (!lines.length) return;
            if (!attached || out.length) out.push("");
            out.push(...lines);
        };
        // The reply's unfinished tail. When part of it is already printed above, this continues it.
        if (this.transcript.md) {
            const pend = this.transcript.md.pending();
            const shown = pend.slice(-Math.max(3, Math.floor(rows / 2)));
            block(
                shown.map((l, i) => (this.transcript.mdLines === 0 && i === 0 && pend.length === shown.length ? `${BULLET} ` : "  ") + l),
                this.transcript.mdLines > 0,
            );
        }
        if (this.transcript.thinking && this.transcript.shouldShowThinking() && !this.transcript.md) {
            const tl = thinkingLines(this.transcript.thinking.trim(), cols).slice(-3);
            block(tl.map((l, i) => (i === 0 ? theme.muted("✻ ") : "  ") + italic(theme.muted(l))));
        }
        for (const [, r] of this.transcript.receiving) {
            block([`${theme.muted(BULLET)} ${bold(redact(r.name))} ${theme.muted(r.chars ? `writing… ${formatTokens(r.chars)} chars` : "preparing…")}`]);
        }
        const progressLines = rows >= 36 ? 8 : 4;
        for (const a of [...this.transcript.active.values(), ...this.transcript.detached.values()]) {
            const lines = [toolLine(displayTitle(a.title, a.tool), "running", this.frame % 6 < 3)];
            if (a.sub) {
                for (const t of a.sub.tools) lines.push(theme.muted(`  ⎿  ${truncate(t, cols - 8)}`));
                const more = a.sub.count - a.sub.tools.length;
                lines.push(theme.subtle(`     ${more > 0 ? `+${more} more tool uses · ` : ""}${formatTokens(a.sub.tokens)} tokens · ${formatDuration(Date.now() - a.sub.startedAt)}`));
            } else if (a.progress.trim()) {
                const pl = a.progress.replace(/\x1b\[[0-9;]*m/g, "").trimEnd().split("\n").slice(-progressLines);
                pl.forEach((l, i) => lines.push(theme.muted((i === 0 ? "  ⎿  " : "     ") + truncate(l, cols - 8))));
            } else if (Date.now() - a.startedAt > 3000) lines.push(theme.subtle(`  ⎿  running… ${formatDuration(Date.now() - a.startedAt)}`));
            block(lines);
        }
        const status: string[] = [];
        const waitingForUser = this.requests.dialogs.length > 0;
        const elapsed = formatDuration(this.activity.elapsed());
        const tokens = this.activity.total;
        const glyph = SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length]!;
        if (!waitingForUser) {
            // Some models send nothing until a whole step is ready (Gemini on Vertex, or thinking that
            // isn't streamed): after a while say what's being waited on, so it doesn't look stuck.
            const waits = this.activity.waiting(Boolean(this.model) && !this.transcript.active.size && !this.transcript.receiving.size);
            const waiting = waits ? ` · ${waits.for === "thinking" ? "thinking" : `waiting for ${shortModel(this.model!)}`}${waits.ms ? ` ${formatDuration(waits.ms)}` : ""}` : "";
            const cancel = this.keyboard.keys.label("chat:cancel")?.replace(/^escape$/, "esc");
            const cancelHint = this.idleCompacting ? `send a message${cancel ? ` or ${cancel} to cancel` : ""}`
                : cancel ? `${cancel} ${this.queue.queued.length ? "to take back the queued message" : "to interrupt"}` : "";
            status.push(`${theme.accent(glyph)} ${theme.accent(this.activity.label)} ${theme.muted(`(${elapsed}${tokens ? ` · ↓ ${formatTokens(tokens)} tokens` : ""}${waiting}${cancelHint ? ` · ${cancelHint}` : ""})`)}`);
        }
        const todos = this.toolState.todos;
        if (this.showTodos && todos.length && todos.some((t) => t.status !== "completed")) status.push(...renderTodos(todos, cols).slice(0, 10));
        for (const q of this.queue.queued) {
            const steering = q.mode === "steer" && this.joins(q);
            const label = steering ? `${theme.accent("↳")} steering: ` : "⏵ queued: ";
            status.push(theme.muted(`  ${label}${truncate(plainText(q.text).replace(/\s+/g, " "), cols - 18)}`));
        }
        if (this.queue.queued.length) status.push(theme.subtle(`    /queue to send now, reorder or remove`));
        return { flow: out, status };
    }

    /** What enter does while a turn runs, and what the other key does (none when it does the same). */
    private followUpPlaceholder(): string {
        const k = this.keyboard.keys.label("chat:submitOtherWay");
        const send = this.keyboard.keys.label("chat:submit") ?? "enter";
        if (!this.backendSteers()) return `Queue a message for after this turn (${send}) · ${getProvider(this.model?.provider ?? "")?.name ?? "this model"} can't take one mid-turn`;
        return this.followUp() === "steer" ? `Steer the current turn (${send})${k ? ` · ${k} to queue it for after` : ""}` : `Queue a message for after this turn (${send})${k ? ` · ${k} to steer now` : ""}`;
    }

    private renderInput(cols: number): string[] {
        const color = this.line.mode === "bash" ? theme.bashMode : this.line.mode === "memory" ? theme.memoryMode : this.mode === "plan" ? theme.planMode : theme.subtle;
        const symbol = this.line.mark || ">";
        const rule = color("─".repeat(Math.max(10, cols - 1)));
        const placeholder = this.line.mode === "bash" ? "Run a shell command" : this.line.mode === "memory" ? "Add to memory" : this.idleCompacting ? "Type a message to stop compacting and send it" : this.busy ? this.followUpPlaceholder() : 'Try "explain this codebase" or "fix the failing test"';
        const r = this.editor.render(cols - 2, color(symbol) + " ", "  ", { showCursor: true, placeholder });
        const maxInput = Math.max(3, termRows() - 12);
        let inputLines = r.lines;
        if (inputLines.length > maxInput) {
            const start = Math.max(0, Math.min(r.cursorRow - Math.floor(maxInput / 2), inputLines.length - maxInput));
            inputLines = inputLines.slice(start, start + maxInput);
        }
        const out = [rule, ...inputLines, rule];
        const menu = this.composer.completions();
        if (menu && menu.items.length) {
            const labelW = Math.min(36, Math.max(...menu.items.map((i) => width(i.label))) + 2);
            menu.items.forEach((it, i) => {
                const sel = i === this.composer.picked;
                const label = padEnd(sel ? theme.permission(it.label) : it.label, labelW);
                out.push(truncate(`  ${label}${it.description ? theme.muted(it.description) : ""}`, cols - 1));
            });
            return out;
        }
        if (this.line.helping) {
            out.push(...shortcutHelp(cols, this.keyboard.keys));
            return out;
        }
        out.push(this.footer(cols));
        return out;
    }

    private footer(cols: number): string {
        let left: string;
        const { hint } = this.line;
        if (hint) left = theme.muted(hint);
        else if (this.line.mode === "bash") left = theme.bashMode("! for bash mode") + theme.muted(" · backspace to exit");
        else if (this.line.mode === "memory") left = theme.memoryMode("# to memorize") + theme.muted(" · backspace to exit");
        else if (this.mode === "default") left = theme.muted("? for shortcuts");
        else {
            const info = MODE_INFO[this.mode];
            left = MODE_COLOR[this.mode](`${info.symbol} ${info.short} on`) + theme.muted(" (shift+tab to cycle)");
        }
        const parts: string[] = [];
        // Watching in the background: lines from these can wake the agent (/bashes lists and stops them).
        let monitors = 0;
        for (const s of this.toolState.shells.values()) if (s.monitor && s.exitCode === null) monitors++;
        if (monitors) parts.push(theme.success(`◉ ${monitors} monitor${monitors === 1 ? "" : "s"}`));
        if (this.model) parts.push(shortModel(this.model));
        if (this.model?.supportsFastMode && (this.session.fastMode ?? this.settings.fastMode)) parts.push("↯ fast");
        const full = this.agent?.context.contextTokens ? this.contextFull() : undefined;
        if (full) {
            const pct = Math.round(Math.min(1, this.agent!.context.contextTokens / full) * 100);
            parts.push(pct >= 70 ? theme.warning(`${pct}% context`) : `${pct}% context`);
        }
        if (this.session?.cost) parts.push(formatCost(this.session.cost, this.session.costUnknown));
        const sched = this.schedules.scheduler;
        if (sched.size) {
            const next = sched.nextAt;
            const due = sched.list().some((j) => j.due);
            parts.push(theme.accent(`⏱ ${sched.size}`) + (due ? " due" : next ? ` next ${shortTime(next)}` : " paused"));
        }
        const waiting = [...(this.toolState.watchers?.values() ?? [])];
        const signIns = waiting.filter((w) => w.kind === "sign-in");
        if (signIns.length) parts.push(theme.warning(signIns.length === 1 ? `${signIns[0]!.label.replace(/^Sign in to /, "")} signed out · /sign-in` : `${signIns.length} sign-ins waiting · /sign-in`));
        const watches = waiting.filter((w) => w.kind !== "sign-in");
        if (watches.length) {
            const bad = watches.some((w) => /failing|conflicts/.test(w.detail ?? ""));
            const text = `↻ watching ${watches.length === 1 ? watches[0]!.label.replace(/ in .*$/, "") : `${watches.length} ${watches.every((w) => w.kind === "pull-request") ? "PRs" : "watches"}`}`;
            parts.push(bad ? theme.warning(text) : text);
        }
        const mcpFailed = [...this.mcp.servers.values()].filter((s) => s.status === "failed").length;
        if (mcpFailed) parts.push(theme.error(`${mcpFailed} MCP failed · /mcp`));
        const custom = this.statusLineText();
        const right = custom !== undefined ? custom : theme.muted(parts.join(" · "));
        const gap = cols - 3 - width(left) - width(right);
        return "  " + left + (gap > 1 ? " ".repeat(gap) + right : "");
    }

    private statusLine?: { text: string; at: number; running: boolean; command: string };

    /**
     * settings.statusLine.command: a shell command that gets session info as
     * JSON on stdin; the first line of its output replaces the footer's right
     * side. Re-run at most every 2 seconds, never blocking the UI.
     */
    private statusLineText(): string | undefined {
        const command = this.settings.statusLine?.command;
        if (!command) return undefined;
        const st = this.statusLine;
        if (st?.command !== command) this.statusLine = { text: "", at: 0, running: false, command };
        const s = this.statusLine!;
        if (!s.running && Date.now() - s.at > 2000) {
            s.running = true;
            const input = JSON.stringify({
                session_id: this.session?.meta.id,
                cwd: this.toolState.cwd,
                model: this.model ? { id: modelRef(this.model), display_name: this.model.name ?? this.model.id } : null,
                permission_mode: this.mode,
                cost_usd: this.session?.cost ?? 0,
                context_tokens: this.agent?.context.contextTokens ?? 0,
                context_window: this.model?.contextWindow ?? null,
            });
            void (async () => {
                try {
                    const proc = Bun.spawn(["sh", "-c", command], { cwd: this.toolState.cwd, env: childEnv(this.settings.env), stdin: new TextEncoder().encode(input), stdout: "pipe", stderr: "ignore" });
                    const timer = setTimeout(() => proc.kill(), 3000);
                    const out = await new Response(proc.stdout).text();
                    clearTimeout(timer);
                    // Colors are kept; cursor moves, clears and resets are dropped.
                    s.text = redact(sanitizeLine(out.split("\n")[0] ?? ""));
                } catch {
                    s.text = theme.error("statusLine failed");
                }
                s.at = Date.now();
                s.running = false;
                this.renderLive();
            })();
        }
        return s.text;
    }
}

function shortModel(m: ModelInfo): string {
    return m.name ?? m.id.replace(/^claude-/, "").replace(/^(anthropic|openai|google|meta-llama|mistralai|x-ai|deepseek|qwen)\//, "");
}

/** How long a startup hook waits for MCP servers to connect, as headless mode does. */
const MCP_START_WAIT_MS = 15_000;

function shortcutHelp(cols: number, keys: TuiKeybindings): string[] {
    // Each hint names the key bound now; one with no key isn't shown.
    const hint = (action: string, text: (key: string) => string) => {
        const key = keys.label(action);
        return key === undefined ? undefined : text(key === "escape" ? "esc" : key);
    };
    const newline = keys.all("chat:newline").filter((k) => k !== "shift+enter");
    const rows = [
        ["! for bash mode", hint("chat:cancel", (k) => `double ${k} to clear or rewind`), hint("chat:cycleMode", (k) => `${k} to cycle modes`)],
        ["/ for commands", hint("chat:externalEditor", (k) => `${k} to edit in $EDITOR`), hint("app:toggleTranscript", (k) => `${k} for verbose output`)],
        ["@ for file paths", `\\⏎${newline.length ? ` or ${newline[newline.length - 1]}` : ""} for newline`, hint("app:toggleTodos", (k) => `${k} to toggle todos`)],
        ["# to memorize", hint("chat:cancel", (k) => `${k} to interrupt (queued first)`), "ctrl+c twice to exit"],
        [hint("chat:submitOtherWay", (k) => `${k}: steer or queue the other way`), "/queue to manage queued messages", hint("chat:stash", (k) => `${k} to stash the prompt`)],
    ];
    const w = Math.floor((cols - 4) / 3);
    return [
        ...rows.map((r) => "  " + r.map((c) => padEnd(theme.muted(truncate(c ?? "", w - 1)), w)).join("")),
        "  " + theme.muted(truncate(keys.all("chat:newline").includes("shift+enter") ? "shift+enter also adds a newline, in terminals that support it" : `Keys: ${keys.path}`, cols - 4)),
    ];
}
