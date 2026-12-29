// The interactive terminal app: prompt, transcript rendering, dialogs,
// permission prompts, and wiring between the agent and the screen.

import { GIT_TOOL_HEADINGS } from "../tools/git-tools";
import { GITHUB_TOOL_HEADINGS } from "../tools/github-tools";
import { BROWSER_TOOL_HEADINGS } from "../tools/browser-tools";
import { SIMULATOR_TOOL_HEADINGS } from "../tools/simulator-tools";
import { COMPUTER_TOOL_HEADINGS } from "../tools/computer-tools";
import { WakeQueue, WatcherMap, formatWakes, stopWatchers, wakeDisplay, type Wake } from "../agent/wakes";
import { spawnSync } from "bun";
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { Screen, type Entry, type Printable } from "./screen";
import { Editor, imagesIn, plainText, withoutImage, type Draft } from "./editor";
import { followUpDefault, loadQueue, saveQueue, type FollowUp, type StoredQueued } from "../agent/queue-store";
import type { Key } from "./keys";
import { CHORD_TIMEOUT_MS, strokeId, type Keymap } from "../keybindings/core";
import { TuiKeybindings, tuiStroke } from "../keybindings/tui";
import { bold, dim, italic, strike, stripAnsi, theme, truncate, width, wrapLine, termCols, termRows, padEnd, sanitizeLine } from "./ansi";
import { inline, MarkdownStream, renderMarkdown } from "./markdown";
import { SelectDialog, InputDialog, MessageDialog, type Dialog } from "./dialogs";
import type { Ask as WorktreeAsk } from "./worktree";
import { BULLET, SPINNER_FRAMES, SPINNER_VERBS, formatDuration, renderDiagnostics, renderDiff, renderFilePreview, resultLines, toolLine, type SelectItem } from "./components";
import { expandMentions } from "../agent/mentions";
import { TerminalFiles } from "./mentions";
import { expandMcpMentions, searchResources } from "../mcp/mentions";
import type { McpAsker } from "../mcp/elicitation";
import { formatBytes } from "../util/files";
import { loadImageFile, prepareImage, type NamedImage, type Prepared, type PrepareOptions } from "../agent/prompt-images";
import { planPaste, readClipboardImage } from "./images";
import { Agent, type Admitted, type AgentEvent, type PermissionRequest, type PermissionResponse, type TurnEndReason } from "../agent/agent";
import { describeTask, endedText, leaveDelegated, leaveShells, SessionBackground } from "../agent/background";
import type { BackendWake } from "../backends/types";
import { IdleCompactTimer } from "../agent/idle-compact";
import { DELEGATE_TOOL } from "../agent/delegation";
import { fireHooks, type HookEvent } from "../agent/hooks";
import { backgroundWork, canAnswerOneOff, GoalController, limitedCodexGoal, loopGoalDropped, nativeGoalBack, nativeGoalEnd, nativeGoalLeft, nativeGoals, nativeGoalStatus, nativeGoalView, parseGoalCommand, queuedGoalSet, sentence, sessionTokens, type NativeGoal } from "../agent/goal";
import { sessionHookServices, sessionStartHooks } from "../agent/session-hooks";
import { Notifier } from "./notify";
import { Session } from "../agent/session";
import { SessionSchedules } from "../agent/schedule-host";
import { CRON_TOOLS } from "../agent/schedule-tools";
import { diskPeers } from "../agent/peers";
import { SESSION_READ_TOOLS } from "../tools/session-tools";
import { shortTime } from "../agent/schedule";
import { appendPromptHistory, loadPromptHistory } from "../agent/session";
import { resetToolState, rewindTargets } from "../agent/checkpoints";
import { buildSystemPrompt } from "../agent/system-prompt";
import { addMemoryNote } from "../agent/memory";
import type { Effort, Settings } from "../config/settings";
import { loadSettings, loadScope, addPermissionRule, onConfigWarning, updateSettings } from "../config/settings";
import { APP_NAME, APP_TITLE, APP_VERSION } from "../config/paths";
import { modeStyle } from "./mode-style";
import { canEnterMode, nextMode, type PermissionMode } from "../permissions/modes";
import { PermissionChecker } from "../permissions/checker";
import { AutoClassifier, REVIEW_REQUEST, reviewText, type ReviewStage } from "../permissions/classifier";
import { toolPath } from "../permissions/rules";
import { McpManager } from "../mcp/manager";
import { BUILTIN_TOOLS, offered } from "../tools/index";
import type { Sampler, Tool, ToolDisplay, ToolState, TodoItem } from "../tools/types";
import { isShellTool } from "../tools/types";
import { killAllShells, runShell, childEnv } from "../tools/bash";
import { availableSearchBackend, formatHits, searchWeb } from "../tools/web-tools";
import { clientFor, listAllModels, cachedListings, defaultModelFrom, resolveModelInfo, reviewTarget, smallModelFor, lookupModel, type ProviderListing } from "../providers/models";
import { fallbackNotice, unavailableReason } from "../providers/model-refs";
import { getProvider, resolveBaseUrl } from "../providers/registry";
import { account, accountSwitch, catalogNote, removedAccount, removedAccountNote, switchHow } from "../providers/accounts";
import { RpcError } from "../server/rpc-error";
import { assistantText, modelRef, parseModelRef, textOf, type ImagePart, type Message, type ModelInfo, type ProviderClient, type TextPart, type ToolCallPart, type UserContent } from "../providers/types";
import { formatCost, formatTokens } from "../providers/pricing";
import { attachmentsNote } from "../providers/files";
import { configuredProviders, storageDescription } from "../auth/credentials";
import { findCli } from "../backends/cli";
import { AGENT_CLIS, agentCli, baseCli } from "../backends/defs";
import { isAgentBackend } from "../backends/types";
import { commandList, commandRefusesImages, openInBrowser, runCommand, type Command } from "../commands/index";
import { loadCustomCommands, slashCommand, type CustomCommand } from "../commands/custom";
import { sessionCompactAt } from "../backends/compact-at";
import { loadSkills, skillMentions, withSkills, type Skill } from "../agent/skills";
import { cliRunsSkills } from "../backends/native-skills";
import { skillTool } from "../tools/skill-tool";
import { pluginsFor } from "../plugins/loader";
import { loadsPluginsNatively, onlyPluginHooks, sessionHookSettings, withoutPluginHooks } from "../plugins/native";
import { displayPath } from "../util/files";
import { HIDDEN_CHANGE, hidesChange } from "../util/hidden-change";
import { redact, redactValues } from "../util/redact";
import { retryWords } from "../agent/retry-words";
import { SESSION_VAR } from "../util/session-processes";
import { SecretStore, secretValueError } from "../agent/secrets";
import { SessionSignIns, type SignInAnswer, type SignInRequest } from "../agent/sign-ins";
import { findRecipe, signInRecipes } from "../agent/sign-in-recipes";
import { onServer } from "../servers/role";
import { SignInDialog } from "./sign-in-dialog";
import type { ConfirmRequest } from "../tools/types";
import { SERVER_TOOLS, type ServerSetup } from "../tools/server-tools";
import { planLimitKey } from "../server/protocol";
import { mergeLimits } from "../backends/limits";
import { steersMidTurn } from "../backends/defs";
import type { PlanLimits, StoppedTask } from "../server/protocol";
import { keepAwake } from "../agent/keep-awake";
import { localFolderOf } from "../config/shared-local";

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

interface ActiveTool {
    call: ToolCallPart;
    title: string;
    tool?: Tool<any>;
    startedAt: number;
    progress: string;
    autoReason?: string;
    sandboxed?: boolean;
    sub?: { label: string; tools: string[]; count: number; tokens: number; startedAt: number };
}

type InputMode = "prompt" | "bash" | "memory";

/** How often the TUI looks at its background shells while one runs (tests shorten it). */
export const backgroundPoll = { ms: 2000 };

export class App {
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
    files: TerminalFiles;
    listings: ProviderListing[] = [];
    model?: ModelInfo;
    client?: ProviderClient;
    agent?: Agent;
    session!: Session;
    /** The session's /goal (src/agent/goal.ts); a new one with each session. */
    goal?: GoalController;
    private goalSession?: Session;
    toolState: ToolState;
    customCommands: CustomCommand[] = [];
    skills: Skill[] = [];
    /** The commands the session's agent CLI said it runs itself (Claude Code's skills and built-ins), by provider. */
    cliCommands?: { provider: string; names: ReadonlySet<string> };
    verbose = false;
    lastResponse = "";

    private dialogs: Dialog[] = [];
    private dialogQueue: Dialog[] = [];
    busy = false;
    /** Compacts a long conversation left idle before its prompt cache expires (src/agent/idle-compact.ts). */
    readonly idleCompact = new IdleCompactTimer({
        plan: (now) => this.agent?.idleCompactPlan(now) ?? null,
        // Not while anything waits on the user, or they're typing: they're back.
        // Nor on a CLI account that was removed (#410): nothing runs there.
        ready: () => !this.busy && !this.exiting && !this.switching && !this.dialogs.length && !this.dialogQueue.length && !this.queued.length && this.editor.isEmpty && !this.pendingSubmit && !this.goal?.pending() && !this.needsAccount(),
        run: () => void this.compactIdle(),
    });
    /** The model the session's CLI last said it served, and for which model and account. */
    private served?: { by: string; id?: string };
    private servedKey = (m: ModelInfo) => `${modelRef(m)}|${this.session.accountId(m.provider)}`;
    servedModel(): string | undefined {
        return this.model && this.served?.by === this.servedKey(this.model) ? this.served.id : undefined;
    }
    /** Where the session compacts by itself, as last worked out for the footer: that reads settings files, and the footer is drawn all through a turn. */
    private compactFull?: { key: string; at?: number };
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
        const key = [this.servedKey(m), this.servedModel(), win, this.agent?.cliCwd, this.agent?.contextTokens, this.settings.autoCompact, this.settings.autoCompactThreshold].join("|");
        if (this.compactFull?.key !== key) this.compactFull = { key, at: this.compactAt() };
        return Math.min(this.compactFull.at || win, win);
    }
    /** The task running is an idle compaction: a message sent meanwhile cancels it and runs. */
    idleCompacting = false;
    private idleDone?: Promise<void>;
    /** It's being stopped for something the user asked for: no "Cancelled". */
    private idleYielding = false;

    /** The user is back (a command): an idle compaction stops, and what they asked for goes ahead. */
    async yieldIdleCompaction() {
        if (!this.idleCompacting) return;
        this.idleYielding = true;
        this.abort?.abort();
        await this.idleDone;
    }
    /** Whether the last renderLive showed just the prompt (no turn, no dialog), to tell when it's back. */
    private wasIdle = false;
    private abort?: AbortController;
    /** Prompts typed while busy, each with the images behind its placeholders, and whether it steers the turn or waits for its end. */
    private queued: QueuedDraft[] = [];
    /** Images being read or shrunk, by attachment id. */
    private preparing = new Map<number, Promise<void>>();
    /** How long sending waits for images still being prepared before going without them. */
    attachWaitMs = 3000;
    /** How images are shrunk (tests replace it). */
    imagePrep: PrepareOptions = {};
    /** A prompt sent while its images were still being prepared: out of the editor, waiting for them. */
    private pendingSubmit?: { draft: Draft; cancel: () => void };
    /** Set once the startup model choice is done. */
    private modelReady = false;
    /** The model of a session resumed at startup, tried before the default. */
    private resumedModel?: string;
    /** A model switch in progress; prompts wait for it so they go to the right model. */
    private switching?: Promise<unknown>;
    private inputMode: InputMode = "prompt";
    private md?: MarkdownStream;
    private mdLines = 0;
    /** The streaming reply: what's been printed of it, and its text so far. */
    private mdEntries: Entry[] = [];
    private mdSource = "";
    private mdCols = 0;
    /** Accepted text held open while an output-limited answer is continued. */
    private continuationSource?: string;
    private thinking = "";
    private receiving = new Map<string, { name: string; chars: number }>();
    private active = new Map<string, ActiveTool>();
    /** Sub-agents still working after the call that started them returned (Codex's own): shown until their turn ends. */
    private detached = new Map<string, ActiveTool>();
    private turnStart = 0;
    private turnTokens = 0;
    /** The agent CLIs' plan limits as last reported, by provider and account (/cost shows them). */
    planLimits = new Map<string, PlanLimits>();
    /** Each account's plan as its CLI said when this terminal checked it ("max"), by planLimitKey: for /cost's headings. */
    accountPlans = new Map<string, string>();
    private streamChars = 0;
    /** The model is thinking (its thinking may not be streamed at all, so nothing else moves). */
    private thinkingNow = false;
    /** When the agent last said anything, to tell a slow model from a stuck one. */
    private lastEventAt = 0;
    /** The busy work is the agent's (a `!` command isn't), so silence means waiting on the model. */
    private agentWork = false;
    private verb = "Thinking";
    private status?: string;
    private showTodos = true;
    private frame = 0;
    private ticker?: ReturnType<typeof setInterval>;
    private ctrlCAt = 0;
    private escAt = 0;
    /** When Esc last found a queued slash command it couldn't take back: the next Esc interrupts. */
    private takeBackBlockedAt = 0;
    private flash?: { text: string; until: number };
    private showHelp = false;
    /** The keybindings file, applied (and reapplied on every save). */
    readonly keys = new TuiKeybindings();
    /** Keys of a chord being typed, handled as usual if it isn't finished. */
    private chordHeld: Key[] = [];
    private chordToken = 0;
    private menuIndex = 0;
    private menuHiddenFor?: string;
    private exitResolve!: () => void;
    private exiting = false;
    /** Exit has started asking what to do with the worktree. */
    private leaving = false;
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
        this.files = new TerminalFiles(init.cwd);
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
        this.toolState.wakes!.onReady(() => this.wake());
        // The user's other sessions, read from disk: the terminal can't drive those another process has open.
        this.toolState.peers = diskPeers(() => this.session.meta.id, () => this.cwd);
        (this.toolState.watchers as WatcherMap).onChange = () => this.renderLive();
        // The user's servers, for an agent to set one up, add one or remove one: from their own machine (a server reaches no other).
        if (!onServer()) this.toolState.servers = this.serverSetup();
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
        return (!this.busy || this.idleCompacting) && !this.dialogs.length && !this.dialogQueue.length && !this.switching && !this.pendingSubmit && !this.exiting && this.modelReady && Boolean(this.session) && !this.goal?.pending() && !this.needsAccount();
    }

    private async runScheduled(prompt: string, label: string, resume = false): Promise<unknown> {
        // An idle compaction stops: the prompt runs on the cache that's still warm, not alongside it.
        if (this.idleCompacting) await this.yieldIdleCompaction();
        // A line of its own, so it doesn't read as part of the answer before it.
        this.print(["", theme.muted(`⏱ ${label}`)]);
        this.scheduledTurn = resume ? "resume" : true;
        // Codex stopped its goal at the limit: the resume makes it active again, for Codex to go on with.
        return this.submitText(resume && limitedCodexGoal(this.nativeGoal) ? "/goal resume" : prompt).finally(() => (this.scheduledTurn = false));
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
        this.compactFull = undefined;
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
            (k) => this.onKey(k),
            () => this.renderLive(),
        );
        const restore = () => this.screen.stop();
        process.on("exit", restore);
        // stderr would scribble over the screen.
        onConfigWarning((msg) => this.notice(msg, "warn"));
        this.keys.watch((km, status) => this.reportKeybindings(km, status));
        for (const sig of ["SIGTERM", "SIGHUP"] as const) process.on(sig, () => void this.exit(0, { signal: true }));

        this.customCommands = loadCustomCommands(this.cwd, this.init.trusted);
        this.skills = loadSkills(this.cwd, this.init.trusted);
        this.printWelcome();
        for (const n of this.init.startupNotes) this.notice(n, "warn");
        if (this.keys.keymap.issues.length) this.reportKeybindings(this.keys.keymap, "start");

        this.mcp.load();
        const approvals = this.mcp.needsApproval();
        if (approvals.length) this.notice(`This project's .mcp.json defines ${approvals.length} MCP server${approvals.length === 1 ? "" : "s"} (${approvals.map((s) => s.name).join(", ")}). Run /mcp to review and enable them.`, "info");
        this.mcpStarting = this.mcp.startAll().catch(() => undefined);
        this.pluginNotices();

        if (this.init.resumeFile) this.resume(this.init.resumeFile);
        else this.session = Session.create(this.cwd);
        this.bindBackground();
        this.schedules.restore();
        this.bindGoal();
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

        if (this.init.resumePicker) await runCommand(this, "/resume");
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
            this.flash = { text: "Checking the worktree… Ctrl+C keeps it and exits now", until: Infinity };
            this.renderLive();
            const ask: WorktreeAsk | undefined = o.signal || !this.screen.interactive ? undefined : async (q) => {
                this.flash = undefined;
                return (await this.showDialog(new SelectDialog({ ...q, numbers: true }))) as "keep" | "remove" | undefined;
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
        this.goal?.dispose();
        this.idleCompact.disarm();
        this.abort?.abort();
        this.signIns.dispose();
        this.dropSignIns();
        stopWatchers(this.toolState);
        this.toolState.wakes?.dispose();
        if (this.backgroundTimer) clearInterval(this.backgroundTimer);
        this.backgroundTimer = undefined;
        const disposed = this.agent?.dispose();
        for (const d of [...this.dialogs, ...this.dialogQueue]) d.cancel();
        this.stopTicker();
        this.keys.close();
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

    private trackSwitch<T>(p: Promise<T>): Promise<T> {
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
            this.status = "Loading model list";
            this.renderLive();
            this.listings = await listAllModels().catch(() => []);
            this.status = undefined;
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
            const choice = (await this.showDialog(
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
            if (choice) await runCommand(this, choice);
            return;
        }
        this.screen.print(["", `${theme.warning("!")} No API key configured yet. Let's add one; it will be stored in ${await storageDescription()}.`]);
        await runCommand(this, "/login");
    }

    private printModelLine() {
        if (!this.model) return;
        const p = getProvider(this.model.provider);
        this.screen.print(theme.muted(`  model: ${this.model.name ?? this.model.id} ${dim(`(${modelRef(this.model)} via ${p?.name ?? this.model.provider})`)} · mode: ${modeStyle[this.mode].label}`));
    }

    async refreshListings(force = false): Promise<ProviderListing[]> {
        this.listings = await listAllModels({ refresh: force }).catch(() => this.listings);
        // fill in details for the current model if it was guessed
        if (this.model) {
            const m = this.listings.find((l) => l.provider.id === this.model!.provider)?.models.find((x) => x.id === this.model!.id);
            if (m) {
                this.model = m;
                if (this.agent) this.agent.model = m;
            }
        }
        return this.listings;
    }

    /** Keep account changes between turns, like model changes. */
    async setAccount(provider: string, id: string) {
        if (this.busy) throw new RpcError("Switch accounts once this response is done, or interrupt it first.", "busy");
        const selected = account(provider, id);
        const had = this.session.backends.get(provider)?.id;
        // Already this one (added again under the same id, #410): what waited for an account goes now.
        if (!this.session.setAccount(provider, selected.id)) return this.releaseForAccount(provider);
        this.schedules.cancelLimitResume("account");
        // As the desktop's: an idle compaction planned on the earlier account's cache doesn't run on the new one.
        if (this.agent?.accountChanged(provider)) this.idleCompact.disarm();
        const name = getProvider(provider)?.name ?? provider;
        const how = switchHow(had, this.session.backends.get(provider)?.id, this.session.messageCount > 0);
        // Kept as the desktop keeps it (one line, the latest of switches with no message between); the model list's
        // caveat is only said here, in the terminal, which has no picker to say it.
        const switched = accountSwitch(provider, selected, name, how, had !== undefined && how !== "native");
        const line = switched ? this.session.recordSwitch(switched).notice : undefined;
        if (line) this.notice(line.text);
        else this.notice(`Using ${name} · ${selected.name}.`);
        const catalog = catalogNote(provider, selected, name);
        if (catalog) this.notice(catalog);
        this.renderLive();
        // As the desktop's (Runtime.setAccount): the process signed in as the earlier account goes now, with its work.
        // Turns it started that wait to be taken over, or that it starts while it's let go of, aren't (dropAdopt, #408).
        // Counted: a second switch meanwhile can finish first (nothing left to let go of), and this one's still going.
        let stopped: StoppedTask[] = [];
        this.releasing.set(provider, (this.releasing.get(provider) ?? 0) + 1);
        try {
            for (const w of this.adopts.filter((w) => w.provider === provider)) this.dropAdopt(w);
            stopped = (await this.agent?.releaseAccountProcess(provider)) ?? [];
        } finally {
            const left = (this.releasing.get(provider) ?? 1) - 1;
            if (left) this.releasing.set(provider, left);
            else this.releasing.delete(provider);
        }
        if (stopped.length) {
            this.session.recordStopped(line, { provider, cli: name, tasks: stopped });
            this.notice(`${name} was restarted for the account change, which stopped:\n${stopped.map((t) => `· ${t.label}`).join("\n")}`, "warn");
            this.renderLive();
        }
        this.releaseForAccount(provider);
    }

    // ---- A removed CLI account (#410): nothing runs on an account the user didn't choose.

    /** Messages held because the account this session used for a CLI (`provider`) was removed: sent once the user picks one. */
    private heldForAccount?: { provider: string; drafts: QueuedDraft[] };

    /** The session's model is a CLI, and the account this session selected for it was removed: the CLI and the account's id. */
    private removedAccount(): { provider: string; id: string } | undefined {
        const provider = this.model?.provider;
        const id = provider && this.session ? removedAccount(provider, this.session.accountId(provider)) : undefined;
        return provider && id ? { provider, id } : undefined;
    }

    /**
     * Nothing may run until the user picks an account for the session's CLI: its account was removed, or messages are
     * held for one (even if it's back, added again under its id: picking it sends them first).
     */
    private needsAccount(): { provider: string; id: string } | undefined {
        const gone = this.removedAccount();
        if (gone) return gone;
        const provider = this.model?.provider;
        return provider && this.heldForAccount?.provider === provider ? { provider, id: this.session.accountId(provider) } : undefined;
    }

    /**
     * The session's CLI account was removed: `draft` (a message about to go) and what's queued behind it are held, not
     * stored or sent, until the user picks an account for the CLI (/account): releaseForAccount sends them then.
     */
    private holdForAccount(gone: { provider: string; id: string }, draft: Draft) {
        const drafts = [...(this.heldForAccount?.drafts ?? []), { ...draft, mode: "queue" as const }, ...this.queued];
        this.queued = [];
        this.heldForAccount = { provider: gone.provider, drafts };
        this.queueUpdated();
        this.notice(`${removedAccountNote(getProvider(gone.provider)?.name ?? gone.provider, gone.id)} Use /account.`, "warn");
    }

    /** An account was picked for `provider`'s CLI (setAccount): the messages held for one go now, in order, each once. */
    private releaseForAccount(provider: string) {
        const held = this.heldForAccount;
        if (this.model?.provider !== provider || this.removedAccount()) return;
        if (held?.provider !== provider) {
            // What waited for it meanwhile (a watch's events, a schedule) can go now.
            this.toolState.wakes?.poke();
            this.schedules.poke();
            return;
        }
        this.releaseHeld();
    }

    /**
     * What was held for an account goes, in order, each once: ahead of anything sent meanwhile. Busy (a message sent
     * while the switch let the CLI go), they run when its turn ends, as queued ones do. Otherwise the first goes once
     * the command that picked the account (/account) is done; until its turn starts, what's sent waits behind them
     * (draining), and leaving the session meanwhile hands them back to the prompt (leaveHeld).
     */
    private releaseHeld() {
        const held = this.heldForAccount;
        if (!held) return;
        this.heldForAccount = undefined;
        this.queued.unshift(...held.drafts);
        this.queueUpdated();
        if (this.busy) return;
        const token = {};
        const session = this.session;
        this.draining = token;
        setTimeout(() => {
            if (this.draining !== token) return;
            if (this.session !== session) {
                this.draining = undefined;
                return;
            }
            const next = this.queued.shift();
            this.queueUpdated();
            if (!next) {
                this.draining = undefined;
                return;
            }
            // Its turn takes over the reservation (startTurn ends it); a command that starts none ends it here.
            void this.submitText(next, undefined, true).finally(() => {
                if (this.draining === token) this.draining = undefined;
            });
        }, 0);
    }

    /** Released messages waiting for their turn to start (releaseHeld): what's sent meanwhile queues behind them. */
    private draining?: object;

    /**
     * Leaving the session (another, or a new one). What's held for its account stays saved with it, held, for when
     * it's opened again; one not saved yet comes back to the prompt. Released ones whose turn hasn't started yet
     * come back to the prompt rather than run in the next session.
     */
    private leaveHeld() {
        if (this.draining) {
            this.draining = undefined;
            this.returnQueued();
        }
        const held = this.heldForAccount;
        if (!held) return;
        this.heldForAccount = undefined;
        if (this.session.persisted) return;
        this.queued.unshift(...held.drafts);
        this.returnQueued();
        this.notice(`${held.drafts.length === 1 ? "The message held for an account is" : "The messages held for an account are"} back in the prompt.`);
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
        const leaving = this.switchNativeGoal(this.agent?.model.provider, info);
        this.dropLoopGoal();
        this.updateHelpers();
        if (!this.agent) this.makeAgent();
        else {
            this.agent.setModel(info, client);
            this.agent.options.nativeWebSearch = this.nativeSearch();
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
        const gone = this.removedAccount();
        const held = this.heldForAccount;
        if (gone) {
            if (held) held.provider = gone.provider;
            if (!opts.quiet) this.notice(`${removedAccountNote(def.name, gone.id, false)} Use /account.`, "warn");
        } else if (held && !opts.quiet) {
            // The user picked a model that runs without that account: where they chose to run, so what was held for
            // an account goes there now, once each, in order (as on the desktop). Not on a model set without being
            // picked (quiet): they stay held.
            this.notice(`Sending ${held.drafts.length === 1 ? "the message" : `the ${held.drafts.length} messages`} held for an account to ${info.name ?? info.id}.`);
            this.releaseHeld();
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
            this.agent?.setModel(this.model, this.client);
        } catch {
            this.model = undefined;
            this.client = undefined;
            void this.agent?.dispose();
            this.agent = undefined;
        }
        this.updateHelpers();
        this.renderLive();
    }

    private nativeSearch(): boolean {
        if (!this.model) return false;
        const def = getProvider(this.model.provider);
        const pref = this.settings.webSearch ?? "auto";
        return def?.kind === "anthropic" && /^https:\/\/api\.anthropic\.com$/.test(resolveBaseUrl(def)) && (pref === "auto" || pref === "anthropic");
    }

    private updateHelpers() {
        this.classifier.setComplete(this.client ? (system, prompt, signal, opts) => this.complete(system, prompt, signal, opts) : undefined);
    }

    /** One-shot completion on a cheap model (summaries), the auto-mode reviewer with `review`, or with `main` on the session's model. */
    async complete(system: string, prompt: string, signal?: AbortSignal, opts?: { main?: boolean; review?: ReviewStage; maxTokens?: number; stopped?: (reason: string | undefined) => void }): Promise<string> {
        let model = this.model!;
        let client = this.client!;
        const smallRef = this.settings.smallModel;
        if (opts?.review) {
            const r = await reviewTarget(this.settings.reviewModel);
            if (r) ({ model, client } = r);
        } else if (opts?.main) {
            // the session's own model
        } else {
            const p = smallRef ? parseModelRef(smallRef) : undefined;
            const chosen = p && (await clientFor(p.provider).then((c) => c, () => undefined));
            if (chosen) {
                client = chosen;
                model = resolveModelInfo(smallRef!) ?? model;
            } else {
                // None set, or its provider was removed or turned off: a small model of the session's provider.
                const small = smallModelFor(model.provider, this.listings);
                if (small) model = small;
            }
        }
        const res = await client.stream(
            // Not a session message, so redact here (WebFetch pages, reviewer prompts).
            { model, system, messages: [{ role: "user", content: [{ type: "text", text: redact(prompt) }] }], tools: [], maxTokens: opts?.maxTokens ?? 2048, effort: "low", lightweight: true, signal, ...(opts?.review ? REVIEW_REQUEST[opts.review] : {}) },
            () => {},
        );
        if (res.usage) {
            const { costOf } = await import("../providers/pricing");
            const c = costOf(res.usage, model);
            this.session.recordUsage(modelRef(model), res.usage, c.usd, c.unknown);
        }
        opts?.stopped?.(res.stopReason);
        return opts?.review ? reviewText(res) : textOf(res);
    }

    /** MCP sampling: the session's own model, the server's token limit, and why it stopped. */
    private sampler(): Sampler {
        return async (system, prompt, signal, maxTokens) => {
            let stopReason: string | undefined;
            const text = await this.complete(system, prompt, signal, { main: true, maxTokens, stopped: (r) => (stopReason = r) });
            return { text, model: this.model ? modelRef(this.model) : "unknown", stopReason };
        };
    }

    tools(): Tool<any>[] {
        const native = this.nativeSearch();
        const builtin = BUILTIN_TOOLS.filter((t) => !(native && t.name === "WebSearch") && !(t.name === "WebSearch" && this.settings.webSearch === "off") && offered(t, this.settings));
        const skill = skillTool(this.skills);
        return [...builtin, ...(skill ? [skill] : []), ...CRON_TOOLS, ...SESSION_READ_TOOLS, ...(this.toolState.servers ? SERVER_TOOLS : []), ...this.mcp.tools()];
    }

    makeAgent() {
        if (!this.model || !this.client) return;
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
                emit: (e) => this.onAgentEvent(e),
                askPermission: (req) => this.askPermission(req),
                saveRules: (rules, scope) => {
                    try {
                        for (const r of rules) addPermissionRule(scope, this.cwd, "allow", r);
                    } catch (e) {
                        this.notice(`Allowed for this session only; the rule wasn't saved. ${redact((e as Error).message)}`, "warn");
                    }
                    this.reloadSettings();
                },
                ui: {
                    askQuestion: (q, opts, multi) => this.askQuestion(q, opts, multi),
                    approvePlan: (plan) => this.approvePlan(plan),
                    requestSecret: (name, purpose, signal) => this.requestSecret(name, purpose, signal),
                    requestSignIn: (req, signal) => this.requestSignIn(req, signal),
                    askSignIn: (req, then) => this.signIns.ask(req, then),
                    confirm: (req, signal) => this.confirm(req, signal),
                },
                drainQueued: (_record, admit) => this.drainQueued(admit),
                unsteered: (steers) => this.unsteered(steers.flatMap((s) => s.texts), steers.map((s) => s.id)),
                wake: (w) => this.adoptWake(w),
                backgroundChanged: () => this.persistBackground(),
            },
            helpers: {
                complete: (s, p, sig) => this.complete(s, p, sig),
                sample: this.sampler(),
                webSearch: async (query, signal) => {
                    const backend = await availableSearchBackend(this.settings.webSearch);
                    if (!backend) throw new Error("Web search is turned off (settings.webSearch = off)");
                    return formatHits(query, await searchWeb(query, backend, signal));
                },
                resolveModel: async (ref) => {
                    const p = parseModelRef(ref);
                    if (!p) return undefined;
                    try {
                        const client = await clientFor(p.provider);
                        const model = resolveModelInfo(ref);
                        return model ? { model, client } : undefined;
                    } catch {
                        return undefined;
                    }
                },
            },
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
        if (!canEnterMode(this.mode, m, () => this.bypassAllowed())) {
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
        this.leaveHeld();
        this.leaveBackground();
        this.session = Session.create(this.cwd);
        prev.release();
        this.bindBackground();
        this.dropSignIns();
        stopWatchers(this.toolState);
        this.toolState.wakes?.clear();
        this.toolState.fileState.clear();
        this.toolState.todos = [];
        this.toolState.secrets?.clear();
        this.leaveBrowser();
        this.checker.resetSession();
        this.makeAgent();
        this.schedules.switchSession();
        this.bindGoal();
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
        if (prev) this.leaveHeld();
        this.session = next;
        if (prev) this.leaveBackground(prev);
        prev?.release();
        this.bindBackground();
        this.dropSignIns();
        stopWatchers(this.toolState);
        this.toolState.wakes?.clear();
        resetToolState(this.toolState, this.session.messages);
        this.toolState.secrets?.clear();
        this.leaveBrowser();
        this.checker.resetSession();
        if (this.agent) this.makeAgent();
        this.replayTranscript();
        this.restoreSavedQueue();
        this.bindGoal();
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
        this.adopts = [];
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
    private persistBackground() {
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

    /** Turns agent CLIs started by themselves, waiting for the session to be free to adopt them (wake). */
    private adopts: BackendWake[] = [];

    /** An agent CLI started a turn by itself: it becomes a wake turn, when nothing else runs. */
    adoptWake(w: BackendWake) {
        if (this.exiting) return;
        // From the process an account change is letting go of: not taken over under the new account.
        if (this.releasing.has(w.provider)) return this.dropAdopt(w);
        this.adopts.push(w);
        this.wake();
    }

    /** Agent CLIs whose process for this session an account change is letting go of (setAccount), with how many such releases are under way. */
    private releasing = new Map<string, number>();

    /**
     * As the desktop's (Runtime.dropAdopt): a turn a CLI started by itself in the process an account change lets go
     * of isn't taken over (#408). What it reported is shown and told to the model.
     */
    private dropAdopt(w: BackendWake) {
        this.adopts = this.adopts.filter((x) => x !== w);
        this.agent?.dropAdopt(w);
    }

    /** A controller for the current session's /goal; a resumed session's goal comes back paused. */
    private bindGoal() {
        if (this.goalSession === this.session) return;
        this.goal?.dispose();
        this.goalSession = this.session;
        // A CLI's own goal was the last session's: this one's comes with its next turn. So was one it left paused.
        this.nativeGoal = undefined;
        this.goalLeft = undefined;
        const session = this.session;
        this.goal = new GoalController({
            session,
            tokens: () => sessionTokens(session),
            canJudge: () => this.helperAnswers(),
            judge: (system, prompt, signal) => this.complete(system, prompt, signal),
            backgroundRunning: () => backgroundWork(this.agent?.delegatedTasks, this.toolState.shells),
            idle: () => !this.busy && !this.queued.length && !this.pendingSubmit && this.session === session,
            notice: (text, level) => {
                session.recordNotice(level, text);
                if (text.startsWith("✓")) this.screen.print((cols) => text.split("\n").flatMap((line) => wrapLine(line, cols - 6)).map((l, i) => (i === 0 ? `  ⎿  ${theme.success(l)}` : `     ${theme.muted(l)}`)));
                else this.notice(text, level);
            },
            changed: () => this.goalChanged(),
            alert: (kind, _text, elapsed) => void this.notifier.notify(kind, elapsed),
            startTurn: (prompt, display) => void this.startTurn(prompt, { display, kind: "command", goal: true }),
        });
        if (session.goal) {
            this.goal.restore(session.goal);
            if (!this.dropLoopGoal()) this.notice(`◎ Goal restored: ${sentence(truncate(session.goal.condition.replace(/\s+/g, " "), 200))} It continues after your next message, or /goal resume.`);
        }
    }

    /** Claude Code and Codex keep goals of their own (and get /goal): the loop's goal doesn't go on with them. True if one was dropped. */
    private dropLoopGoal(): boolean {
        const provider = this.model?.provider;
        if (!nativeGoals(provider)) return false;
        const dropped = this.goal?.clear();
        const said = dropped && loopGoalDropped(dropped, provider!);
        if (said) {
            this.session.recordNotice("info", said);
            this.notice(said);
        }
        return Boolean(dropped);
    }

    /** Whether one-off requests (titles, the /goal check) have a model that answers them: not Claude Code or Codex, which run whole turns only. */
    helperAnswers(): boolean {
        return canAnswerOneOff(this.settings.smallModel, this.model?.provider);
    }

    /** A goal check or retry is coming: the session isn't free for other automatic prompts (scheduled ones). */
    goalPending(): boolean {
        return this.goal?.pending() ?? false;
    }

    /** /goal clear: a /goal <condition> sent mid-turn, still waiting in the queue, goes too. Their conditions. */
    dropQueuedGoals(): string[] {
        const dropped = this.queued.flatMap((d) => {
            const c = queuedGoalSet(plainText(d.text));
            return c === undefined ? [] : [{ d, c }];
        });
        if (!dropped.length) return [];
        this.queued = this.queued.filter((d) => !dropped.some((x) => x.d === d));
        this.queueUpdated();
        return dropped.map((x) => x.c);
    }

    /** Claude Code's or Codex's own goal, as it last reported it (src/agent/goal.ts NativeGoal). */
    nativeGoal?: NativeGoal;
    /** A CLI's goal paused as the session switched away from that CLI (#412): shown again, with how to go on, back on it. */
    private goalLeft?: NativeGoal;

    /**
     * The model switched from provider `from` to `to`. A CLI's own goal stays with that CLI: another provider doesn't
     * carry it on, and one going on pauses there, so the CLI starts no turns of its own for it while the session is on
     * another model (its background work goes on). Back on that CLI, a goal left paused shows again, and how to go on is
     * said. As the app's server does (Runtime.switchNativeGoal).
     */
    private async switchNativeGoal(from: string | undefined, to: ModelInfo) {
        const had = this.nativeGoal;
        if (had && had.provider !== to.provider) this.nativeGoal = undefined;
        const left = this.goalLeft;
        if (left && left.provider === to.provider) {
            this.goalLeft = undefined;
            this.nativeGoal = left;
            const message = nativeGoalBack(left);
            this.session.recordNotice("info", message);
            this.notice(message);
        }
        if (from && from !== to.provider && nativeGoals(from) && this.agent) {
            const name = getProvider(from)?.name ?? from;
            let paused: NativeGoal | undefined;
            try {
                paused = await this.agent.pauseNativeGoal(from);
            } catch (e) {
                const message = `Couldn't pause ${name}'s goal (${redact((e as Error).message)}). ${name} may go on with it by itself; its turns aren't taken up while this session is on another model.`;
                this.session.recordNotice("warn", message);
                this.notice(message, "warn");
            }
            if (paused) {
                const background = this.agent.backgroundTasks().filter((t) => t.provider === from && t.status === "running").length;
                const message = nativeGoalLeft(paused, background);
                this.session.recordNotice("info", message);
                this.notice(message);
            }
            const kept = paused ?? (had?.provider === from && had.status === "paused" ? had : undefined);
            if (kept) this.goalLeft = kept;
        }
    }

    /** After the running turn has been stopped: the /goal command that stopped it (clear, pause), sent to the CLI then. */
    private afterStop?: string;

    /** /goal goes to the session's agent CLI (Claude Code, Codex) rather than the loop here. */
    nativeGoals(): boolean {
        return nativeGoals(this.model?.provider);
    }

    /**
     * /goal on Claude Code or Codex: what needs no turn is answered here, a clear or pause mid-turn stops the
     * turn and is sent after. False: it's sent to the CLI as it is (queued while a turn runs).
     */
    nativeGoalCommand(text: string, args: string): boolean {
        const c = parseGoalCommand(args);
        if (c.kind === "invalid") {
            this.notice(c.message, "error");
            return true;
        }
        if (baseCli(this.model?.provider) === "claude-code" && (c.kind === "pause" || c.kind === "resume")) {
            this.notice(c.kind === "pause" ? "Claude Code's goals don't pause: press esc to stop the turn (it carries on with your next message), or /goal clear." : "Claude Code carries on with the goal when you send a message.");
            return true;
        }
        if (!this.busy) return false;
        if (c.kind === "status") {
            this.notice(nativeGoalStatus(this.nativeGoal, true));
            return true;
        }
        if (c.kind === "clear" || c.kind === "pause") {
            this.afterStop = text;
            this.interrupt();
            return true;
        }
        return false;
    }

    private nativeGoalReported(g: NativeGoal | null) {
        const end = g && nativeGoalEnd(g);
        if (end) {
            // Said once, as it ends: Codex still reports a met goal at the start of later runs.
            if (this.nativeGoal?.condition === g!.condition) {
                const failed = g!.status === "failed";
                this.session.recordNotice(failed ? "warn" : "info", end);
                this.screen.print((cols) => ["", ...end.split("\n").flatMap((line, i) => wrapLine(line, cols - 6).map((l, j) => (i === 0 && j === 0 ? `  ⎿  ${failed ? theme.warning(l) : theme.success(l)}` : `     ${theme.muted(l)}`)))]);
            }
            g = null;
        }
        this.nativeGoal = g ?? undefined;
        this.renderLive();
    }

    private goalChanged() {
        // A check or a wait has a spinner and a clock of its own while no turn runs.
        if (this.goal?.pending() && !this.busy) this.startTicker();
        else if (!this.busy) this.stopTicker();
        this.renderLive();
    }

    /** The line under the output while a goal is set. */
    private goalLine(cols: number): string | undefined {
        const v = this.goal?.view() ?? (this.nativeGoal ? nativeGoalView(this.nativeGoal, this.busy) : undefined);
        if (!v) return undefined;
        if (v.judge === "native") {
            const turns = v.turns ? ` · ${v.turns} check${v.turns === 1 ? "" : "s"}` : "";
            if (v.state === "paused") return truncate(`${theme.muted(`◎ /goal (${v.by})`)} ${theme.subtle(`· ${v.note ?? "paused"} · /goal clear removes it`)}`, cols - 1);
            return truncate(`${theme.accent(`◎ /goal active (${v.by})`)} ${theme.muted(`· ${formatDuration(Date.now() - v.since)}${turns}`)}`, cols - 1);
        }
        const clock = formatDuration(Date.now() - v.since);
        const turns = v.turns ? ` · ${v.turns} check${v.turns === 1 ? "" : "s"}` : "";
        if (v.state === "paused") return truncate(`${theme.muted("◎ /goal paused")} ${theme.subtle(`· send a message or /goal resume to continue · /goal clear removes it`)}`, cols - 1);
        if (v.state === "checking" || v.state === "waiting") {
            const glyph = SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length]!;
            const what = v.state === "checking" ? "Checking the goal…" : v.retryAt ? `Retrying in ${formatDuration(Math.max(0, v.retryAt - Date.now()))}` : "Waiting for background tasks before checking the goal";
            return truncate(`${theme.accent(glyph)} ${theme.accent(what)} ${theme.muted(`(${clock}${turns} · ${(this.keys.label("chat:cancel") ?? "esc").replace(/^escape$/, "esc")} to pause)`)}`, cols - 1);
        }
        return truncate(`${theme.accent("◎ /goal active")} ${theme.muted(`· ${clock}${turns}`)}`, cols - 1);
    }

    /** /clear or /resume: SessionEnd for the old session, then SessionStart for the new one. */
    private sessionSwitched(prev: Session, how: "clear" | "resume") {
        const id = this.session.meta.id;
        const session = this.session;
        const switched = this.sessionHook("SessionEnd", { session_id: prev.meta.id, reason: how }).then(() => (this.session === session ? this.sessionHook("SessionStart", { session_id: id, source: how }) : undefined));
        // A prompt sent while SessionEnd still runs waits for SessionStart's context too.
        session.hooksStarting = switched.catch(() => undefined);
    }

    /** SessionStart and SessionEnd hooks only inform: they run in the background, and problems show as notices. */
    private async sessionHook(event: HookEvent, payload: Record<string, unknown>, signal?: AbortSignal, settings = sessionHookSettings(this.settings, this.model?.provider)): Promise<void> {
        // SessionStart also loads memory files (InstructionsLoaded) and keeps its context for the first prompt.
        if (event === "SessionStart") {
            const warn = (msg: string, level: "info" | "warn" = "warn") => this.notice(msg, level);
            // A second batch (the plugins', once the model is known) adds to what the first prompt waits for.
            const before = this.session.hooksStarting;
            const started = sessionStartHooks(settings, this.session, String(payload.source), this.toolState.cwd, warn, sessionHookServices({ session: () => this.session, warn, complete: this.client ? (s, p, sig) => this.complete(s, p, sig) : undefined, mcpTools: () => this.mcp.tools(), mcpReady: () => Promise.race([this.mcpStarting, Bun.sleep(MCP_START_WAIT_MS)]) }));
            if (before) this.session.hooksStarting = Promise.all([before, this.session.hooksStarting]).then(() => {});
            return started;
        }
        await fireHooks(settings, event, { session_id: this.session?.meta.id, ...payload }, this.toolState.cwd, (msg, level = "warn") => this.notice(msg, level), signal);
    }

    private replayTranscript() {
        const msgs = this.session.messages;
        const id = this.session.meta.id;
        const count = msgs.length;
        const tail = msgs.slice(-40);
        const from = count - tail.length;
        // How turns ended where the messages don't say (an error, a limit): each after the message before it.
        const notices = this.session.notices.filter((n) => n.index > from).sort((a, b) => a.index - b.index);
        this.screen.print((cols) => {
            const out: string[] = ["", historyRule(`Resumed session ${id} · ${count} messages`, cols)];
            let next = 0;
            const noticesUpTo = (index: number) => {
                for (; next < notices.length && notices[next]!.index <= index; next++) {
                    const n = notices[next]!;
                    const color = n.level === "error" ? theme.error : n.level === "warn" ? theme.warning : theme.muted;
                    out.push(...wrapLine(`${n.wake ? "↻ " : ""}${n.text}`, cols - 6).map((l, i) => (i === 0 ? `  ⎿  ` : "     ") + color(l)));
                    // Its details (the background tasks it stopped): a short line each, under it.
                    for (const d of n.details ?? []) out.push(`     ${theme.muted(truncate(`· ${d}`, cols - 6))}`);
                }
            };
            tail.forEach((m, i) => {
                noticesUpTo(from + i);
                if (m.role === "user") {
                    const kind = m.meta?.kind ?? "prompt";
                    // Messages from other sessions that joined the turn here: who sent each, and what it said.
                    for (const p of m.meta?.peers ?? []) out.push("", ...wrapLine(theme.muted("↻ ") + theme.subtle(truncate(`Message from “${p.from.title}”: ${p.text}`, cols * 2)), cols - 2));
                    // A message from another session: who sent it, then what it said.
                    if (kind === "wake") out.push("", ...wrapLine(theme.muted("↻ ") + theme.subtle(truncate(`${m.meta?.from ? `Message from “${m.meta.from.title}”: ` : ""}${m.meta?.display ?? ""}`, cols * 2)), cols - 2));
                    else if (kind === "prompt" || kind === "summary") {
                        const t = (m.meta?.display ?? textOf(m)).replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
                        if (t) out.push("", ...wrapLine(theme.muted("> ") + truncate(t, cols * 3), cols - 2));
                        const note = attachmentsNote(m.content);
                        if (note) out.push(...(t ? [] : [""]), ...wrapLine(theme.subtle(`  ${truncate(note, cols * 2)}`), cols - 2));
                    }
                } else {
                    // A Claude Code or Codex turn ends with what it did ("[Codex used: …]"): shown as its actions, one a line.
                    // Replay one Markdown document for the answer, even when the
                    // history tail begins halfway through its continuation chain.
                    const at = from + i;
                    const link = msgs[at + 1];
                    const continues = link?.role === "user" && link.meta?.kind === "continuation" && msgs[at + 2]?.role === "assistant";
                    const previous = msgs[at - 1];
                    const display = previous?.role === "user" && previous.meta?.kind === "continuation"
                        ? { ...m, content: [{ type: "text" as const, text: assistantText(msgs.slice(0, at - 1)) }, ...m.content] }
                        : m;
                    const { text: t, actions } = splitActionsNote(display);
                    if (t && !continues) {
                        const md = renderMarkdown(t, cols - 2);
                        out.push("", ...md.slice(0, 30).map((l, i) => (i === 0 ? `${BULLET} ` : "  ") + l));
                        if (md.length > 30) out.push(theme.subtle(`  … +${md.length - 30} lines`));
                    }
                    const tools = [...m.content.flatMap((p) => (p.type === "tool_call" ? [p.name] : [])), ...actions];
                    for (const name of tools.slice(0, 8)) out.push(theme.muted(truncate(`  ${BULLET} ${name}`, cols - 2)));
                    if (tools.length > 8) out.push(theme.subtle(`  … +${tools.length - 8} more`));
                }
            });
            noticesUpTo(Infinity);
            out.push("", historyRule("end of resumed history", cols), "");
            return out;
        });
        if (!this.session.model || this.init.modelRef) return;
        // At startup initModel() picks it up; switching it here too would race that.
        if (this.modelReady) void this.trackSwitch(this.setModel(this.session.model, { quiet: true }).catch(() => false));
        else this.resumedModel = this.session.model;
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

    private printUser(text: string) {
        this.screen.print((cols) => {
            const body = text.split("\n").flatMap((l) => wrapLine(l, cols - 4));
            const shown = body.length > 12 ? [...body.slice(0, 10), theme.subtle(`… +${body.length - 10} lines`)] : body;
            return ["", ...shown.map((l, i) => (i === 0 ? theme.muted("> ") : "  ") + theme.user(l))];
        });
    }

    /** A turn an event started (a watched PR): one dim line, not a prompt of the user's. */
    private printWake(label: string) {
        this.screen.print((cols) => ["", ...wrapLine(theme.muted("↻ ") + theme.subtle(label), cols - 2)]);
    }

    private printAssistant(lines: string[]) {
        if (!lines.length) return;
        const out: string[] = [];
        for (const l of lines) {
            if (this.mdLines === 0) out.push("", `${BULLET} ${l}`);
            else out.push(`  ${l}`);
            this.mdLines++;
        }
        this.mdEntries.push(this.screen.print(out));
    }

    private flushStream() {
        if (this.md) {
            this.printAssistant(this.md.finish());
            this.md = undefined;
            // Streamed at the width it started with; from the next resize on, lay out the whole reply again.
            const source = redact(this.mdSource);
            if (this.mdEntries.length && source.trim()) {
                this.screen.replace(this.mdEntries, (cols) => assistantLines(renderMarkdown(source, cols - 2)));
                // Resized while it streamed: show it at the width the window has now.
                if (termCols() !== this.mdCols) this.screen.redraw();
            }
        }
        this.mdLines = 0;
        this.mdEntries = [];
        this.mdSource = "";
        this.continuationSource = undefined;
        this.flushThinking();
    }

    private shouldShowThinking(): boolean {
        if (this.settings.showThinking) return true;
        // Anthropic "updates" display: short progress notes, always shown (Claude Code's too).
        const provider = this.model?.provider ?? "";
        return getProvider(provider)?.kind === "anthropic" || baseCli(provider) === "claude-code";
    }

    private flushThinking() {
        const t = this.thinking.trim();
        this.thinking = "";
        if (!t || !this.shouldShowThinking()) return;
        const max = this.verbose ? 400 : this.settings.showThinking ? 60 : 8;
        this.screen.print((cols) => {
            const lines = thinkingLines(t, cols);
            const shown = lines.slice(0, max);
            const out = ["", ...shown.map((l, i) => (i === 0 ? theme.muted("✻ ") : "  ") + italic(theme.muted(l)))];
            if (lines.length > max) out.push(theme.subtle(`  … +${lines.length - max} lines (${this.keys.label("app:toggleTranscript") ?? "/config"} to show more next time)`));
            return out;
        });
    }

    // -----------------------------------------------------------------------
    // Agent events

    private onAgentEvent(e: AgentEvent) {
        this.lastEventAt = Date.now();
        this.agentWork = true;
        switch (e.type) {
            case "activity":
                this.status = e.text;
                break;
            case "request_start":
                if (!e.continuation && this.continuationSource !== undefined) this.flushStream();
                this.status = undefined;
                this.thinkingNow = false;
                break;
            case "text": {
                this.thinkingNow = false;
                // Reasoning between continuation fragments must not split their Markdown
                // (the previous fragment can end inside a line or a code fence).
                if (this.thinking && this.continuationSource === undefined) this.flushThinking();
                if (!this.md) {
                    this.mdCols = termCols();
                    this.md = new MarkdownStream(this.mdCols - 2);
                    this.mdLines = 0;
                }
                this.streamChars += e.text.length;
                this.mdSource += e.text;
                this.printAssistant(this.md.push(e.text));
                break;
            }
            case "thinking":
                this.thinkingNow = true;
                this.thinking += e.text;
                this.streamChars += e.text.length;
                break;
            case "tool_call_start":
                this.thinkingNow = false;
                if (this.continuationSource === undefined) this.flushStream();
                this.receiving.set(e.id, { name: e.name, chars: 0 });
                break;
            case "tool_call_delta": {
                const r = this.receiving.get(e.id);
                if (r) r.chars += e.partial.length;
                this.streamChars += e.partial.length;
                break;
            }
            case "server_tool":
                this.thinkingNow = false;
                if (this.continuationSource === undefined) this.flushStream();
                if (e.name === "web_search") this.screen.print(["", toolLine("Web Search", "ok")]);
                else if (e.name === "web_search_result") {
                    const detail = e.detail;
                    this.screen.print((cols) => resultLines(detail, cols, 1));
                }
                break;
            case "assistant": {
                if (e.message.stopReason === "max_tokens" && !e.message.content.some((p) => p.type === "tool_call")) {
                    this.continuationSource = this.mdSource;
                } else this.flushStream();
                this.receiving.clear();
                const t = (e.answer ?? textOf(e.message)).trim();
                if (t) this.lastResponse = t;
                break;
            }
            case "tool_start":
                this.receiving.delete(e.call.id);
                this.active.set(e.call.id, { call: e.call, title: redact(e.title), tool: e.tool, startedAt: Date.now(), progress: "" });
                break;
            case "tool_progress": {
                const a = this.active.get(e.id);
                if (a) a.progress = (a.progress + e.text).slice(-8000);
                break;
            }
            case "tool_approved": {
                const a = this.active.get(e.id);
                if (a) {
                    a.autoReason = e.reason && redact(e.reason);
                    a.sandboxed = e.sandboxed;
                }
                break;
            }
            case "tool_end": {
                const a = this.active.get(e.call.id);
                // Retitled at its end (a backend's web search, whose query comes then).
                if (a && e.title) a.title = redact(e.title);
                this.printSkippedPlan(e.call);
                this.printToolResult(e.call, e.result, e.durationMs);
                this.active.delete(e.call.id);
                // A shell it started (or stopped) is in the list now, and looked at from here on, not from the turn's end.
                this.persistBackground();
                break;
            }
            case "notice":
                // An in-flight continuation can still fail after a tool header or
                // notice; keep the accepted prefix and renderer available to retry.
                if (this.continuationSource === undefined) this.flushStream();
                this.notice(e.message, e.level);
                break;
            case "starts_over":
            case "retry":
                // It waits to ask for the response again (`keep`): what's shown stays until then.
                if (e.type === "retry" && e.keep) {
                    this.status = `${retryWords(e.reason).slice(0, 80)} · retrying (attempt ${e.attempt})`;
                    break;
                }
                if (this.md?.hasContent || this.mdLines) this.notice("(connection problem; the partial response above was discarded and is being retried)", "warn");
                // A retry discards only this request's partial output. Rebuild the
                // renderer with the accepted prefix, including its open Markdown state.
                if (this.continuationSource !== undefined) this.screen.replace(this.mdEntries, []);
                this.md = undefined;
                this.mdLines = 0;
                this.mdEntries = [];
                this.mdSource = "";
                this.thinking = "";
                this.thinkingNow = false;
                this.receiving.clear();
                if (this.continuationSource !== undefined) {
                    this.mdCols = termCols();
                    this.md = new MarkdownStream(this.mdCols - 2);
                    this.mdSource = this.continuationSource;
                    this.printAssistant(this.md.push(this.mdSource));
                    this.screen.redraw();
                }
                this.status = e.type === "starts_over" ? undefined : `${retryWords(e.reason).slice(0, 80)} · retrying in ${Math.ceil(e.delayMs / 1000)}s (attempt ${e.attempt})`;
                break;
            case "goal":
                // Not from a CLI the session has switched away from (its goal paused there as the switch went through).
                if (e.goal && e.goal.provider !== this.model?.provider) break;
                this.nativeGoalReported(e.goal);
                break;
            case "cli_commands":
                this.cliCommands = { provider: e.provider, names: new Set(e.names) };
                break;
            case "limits":
                {
                    const key = planLimitKey(e.limits.provider, e.limits.accountId);
                    const prev = this.planLimits.get(key);
                    if (!prev || prev.at <= e.limits.at) this.planLimits.set(key, mergeLimits(prev, e.limits, e.partial, e.full));
                }
                break;
            case "usage":
                if (e.usage.resolvedModel && this.model) this.served = { by: this.servedKey(this.model), id: parseModelRef(e.usage.resolvedModel)?.id };
                this.turnTokens += e.usage.outputTokens;
                this.streamChars = 0;
                this.thinkingNow = false;
                break;
            case "compacts_at":
                this.compactFull = undefined;
                break;
            case "compact_start":
                this.verb = e.idle ? "Compacting while idle" : "Compacting conversation";
                break;
            case "compact_end": {
                const hasSummary = Boolean(e.summary.trim());
                this.screen.print([
                    "",
                    theme.muted(
                        e.idle
                            ? `✻ Compacted while idle, before the prompt cache expired${hasSummary ? ` · ${this.verbose ? "summary below" : "/summary to view"}` : ""} · /config to turn off`
                            : `✻ Conversation compacted${hasSummary ? ` · ${this.verbose ? "summary below" : "/summary to view the summary"}` : ""}`,
                    ),
                ]);
                if (this.verbose && hasSummary) {
                    const summary = e.summary;
                    this.screen.print((cols) => renderMarkdown(summary, cols - 4).map((l) => "  " + dim(l)));
                }
                this.verb = SPINNER_VERBS[Math.floor(Math.random() * SPINNER_VERBS.length)]!;
                break;
            }
            case "subagent":
                this.onSubagentEvent(e.parentId, e.label, e.event);
                break;
            case "turn_end":
                this.flushStream();
                this.receiving.clear();
                if (e.reason === "aborted") {
                    this.screen.print(theme.error(`  ⎿  Interrupted · What should ${APP_TITLE} do instead?`));
                    // Messages queued for the interrupted turn go back to the prompt instead of running.
                    this.returnQueued();
                } else if (e.reason === "max_turns") this.notice(`--max-turns ${this.init.maxTurns} limits each prompt; send a message to let it continue.`);
                break;
        }
        this.renderLive();
    }

    private onSubagentEvent(parentId: string, label: string, e: AgentEvent) {
        let a = this.active.get(parentId) ?? this.detached.get(parentId);
        // One working after its call returned (Codex's spawn does at once): shown on its own while it works.
        if (!a && (e.type === "request_start" || e.type === "tool_start")) {
            // A background task's time counts from its start, not from when its call returned.
            const startedAt = this.agent?.delegatedTasks.find((t) => t.callId === parentId)?.startedAt ?? Date.now();
            a = { call: { type: "tool_call", id: parentId, name: "Task", input: { description: label } }, title: redact(`Task(${label})`), startedAt, progress: "" };
            this.detached.set(parentId, a);
        }
        if (!a) return;
        a.sub ??= { label, tools: [], count: 0, tokens: 0, startedAt: a.startedAt };
        if (e.type === "tool_start") {
            a.sub.count++;
            a.sub.tools.push(redact(e.title));
            if (a.sub.tools.length > 3) a.sub.tools.shift();
        } else if (e.type === "usage") a.sub.tokens += e.usage.outputTokens + e.usage.inputTokens + (e.usage.cacheReadTokens ?? 0);
        else if (e.type === "activity") a.progress = e.text ?? "";
        else if (e.type === "notice" && e.level === "error") a.progress = e.message;
        else if (e.type === "turn_end" && this.detached.get(parentId) === a) {
            this.detached.delete(parentId);
            const { count, tokens, startedAt } = a.sub;
            const ok = e.reason === "done" || e.reason === "max_turns";
            this.screen.print(["", toolLine(a.title, ok ? "ok" : "error"), theme.muted(`  ⎿  ${ok ? "Done" : e.reason === "aborted" ? "Stopped" : "Failed"} (${count} tool use${count === 1 ? "" : "s"} · ${formatTokens(tokens)} tokens · ${formatDuration(Date.now() - startedAt)})`)]);
        }
    }

    private printToolResult(call: ToolCallPart, result: { content: string; isError?: boolean; display?: ToolDisplay }, durationMs: number) {
        const a = this.active.get(call.id);
        const title = a?.title ?? call.name;
        const tool = a?.tool;
        const autoReason = a?.autoReason;
        const sandboxed = a?.sandboxed;
        const sub = a?.sub ? { ...a.sub } : undefined;
        const verbose = this.verbose;
        const todos = this.toolState.todos.map((t) => ({ ...t }));
        const denied = /^The user declined/.test(result.content);
        const content = redact(result.content);
        const state = denied ? "denied" : result.isError ? "error" : "ok";
        const d = result.display && shownDisplay(result.display);
        const max = verbose ? 200 : 4;
        // Laid out again for the new width after a resize, from what was known when it finished.
        this.screen.print((cols) => {
            const out: string[] = ["", toolLine(displayTitle(title, tool), state)];
            if (sandboxed && autoReason === "sandboxed") out.push(theme.subtle("  ⎿  ran in the sandbox"));
            else if (autoReason && autoReason !== "hook") out.push(theme.subtle(`  ⎿  auto-approved${sandboxed ? " (sandboxed)" : ""}: ${truncate(autoReason, cols - 34)}`));
            if (call.name === "Task" && d?.summary === "Started in the background") {
                const id = /background task (task-\d+)/.exec(content)?.[1];
                out.push(theme.muted(`  ⎿  Running in the background${id ? ` as ${id}` : ""} · /tasks shows it`));
            } else if ((call.name === "Task" || call.name === DELEGATE_TOOL) && sub) {
                out.push(theme.muted(`  ⎿  ${result.isError ? "Failed" : "Done"} (${sub.count} tool use${sub.count === 1 ? "" : "s"} · ${formatTokens(sub.tokens)} tokens · ${formatDuration(durationMs)})`));
                if (verbose) out.push(...resultLines(content, cols, 40));
            } else if (denied) {
                const fb = content.match(/said:\n([\s\S]*)$/)?.[1];
                out.push(theme.warning(`  ⎿  ${fb ? `Declined: ${truncate(fb.split("\n")[0]!, cols - 18)}` : "Declined by user"}`));
            } else if (result.isError) {
                out.push(...resultLines(content, cols, verbose ? 40 : 3, theme.error));
            } else if (call.name === "TodoWrite") {
                out.push(...renderTodos(todos, cols));
            } else if (d?.diff) {
                const { path, before, after } = d.diff;
                out.push(theme.muted(`  ⎿  ${d.summary ?? "Updated"}`));
                const body = before ? renderDiff(path, before, after, cols - 6, { maxLines: verbose ? 400 : 24 }) : renderFilePreview(path, after, cols - 6, verbose ? 400 : 10);
                out.push(...body.map((l) => "     " + l));
                if (d.diagnostics) out.push(...renderDiagnostics(d.diagnostics, cols, verbose ? 40 : 3));
            } else if (d?.body !== undefined || call.name === "Bash" || call.name === "BashOutput") {
                // With a display, its body is what to show (none: the summary says it all).
                const body = d ? (d.body ?? "") : content;
                if (d?.summary) out.push(theme.muted(`  ⎿  ${d.summary}`));
                if (body.trim()) out.push(...resultLines(body, cols, max, (s) => s));
                else if (!d?.summary) out.push(theme.muted("  ⎿  (no output)"));
            } else if (d?.summary) {
                out.push(theme.muted(`  ⎿  ${d.summary}`));
                if (verbose) out.push(...resultLines(content, cols, 40).map((l) => l.replace("  ⎿  ", "     ")));
            } else {
                out.push(...resultLines(content, cols, max));
            }
            return out;
        });
    }

    // -----------------------------------------------------------------------
    // Permissions and UI bridges

    async showDialog<T>(d: Dialog & { done: Promise<T> }): Promise<T> {
        this.pushDialog(d);
        try {
            return await d.done;
        } finally {
            // A cancelled dialog is removed even if it hasn't been shown yet.
            this.popDialog(d);
        }
    }

    pushDialog(d: Dialog) {
        // A sub-agent must never redirect keystrokes meant for a masked input
        // into a permission or question. All interactive dialogs share the queue.
        // A progress box waits on work that may itself need an answer: that question
        // goes on top of it, or the two would wait on each other.
        const top = this.dialogs[this.dialogs.length - 1];
        if (top?.yields) this.dialogs.push(d);
        else if (this.dialogs.length || this.dialogQueue.length) this.dialogQueue.push(d);
        else this.dialogs.push(d);
        this.renderLive();
    }

    popDialog(d: Dialog) {
        this.dialogs = this.dialogs.filter((x) => x !== d);
        this.dialogQueue = this.dialogQueue.filter((x) => x !== d);
        if (!this.dialogs.length && !this.exiting) {
            // One abort can settle several dialogs together. Let their cleanup
            // remove queued prompts before deciding which one to display next.
            queueMicrotask(() => {
                if (this.dialogs.length || this.exiting) return;
                const next = this.dialogQueue.shift();
                if (next) this.dialogs.push(next);
                this.renderLive();
                if (!next) this.schedules.poke();
            });
        }
        this.renderLive();
    }

    private askPermission(req: PermissionRequest): Promise<PermissionResponse> {
        return req.signal?.aborted ? Promise.resolve({ allow: false }) : this.permissionDialog(req);
    }

    private async permissionDialog(req: PermissionRequest): Promise<PermissionResponse> {
        const { tool, decision } = req;
        // What's shown never holds a secret; what the answer is about (the file, the rules) stays as asked.
        const input = redactValues(req.input ?? {}) as Record<string, any>;
        const preview = req.preview && shownDisplay(req.preview);
        const [askedTitle, reason, classifierReason, summary] = [req.title, decision.reason, req.classifierReason, req.summary].map((t) => t && redact(t));
        const cols = termCols();
        const header: string[] = [];
        let title = "Tool use";
        // Where the rule is saved: a worktree made for a session shares its main checkout's (localFolderOf).
        const projectName = localFolderOf(this.cwd).split("/").pop() || this.cwd;
        type Choice = "yes" | "session" | "always" | "session-edits" | "no";
        const items: SelectItem<Choice>[] = [{ label: "Yes", value: "yes" }];
        if (decision.grant) items.push({ label: `Yes, and allow ${bold(redact(decision.grant.label))} for the session`, value: "session" });
        const suggestions = decision.suggestions ?? [];
        // Where a generated summary can't be checked against the command, more of the command shows.
        let hiddenNote = "";

        if (req.agentLabel) header.push(theme.muted(`Requested by sub-agent: ${redact(req.agentLabel)}`), "");
        if (isShellTool(tool.name)) {
            title = tool.name === "Monitor" ? "Monitor command" : req.secrets?.length ? "Bash command with secrets" : "Bash command";
            const cmd = String(input.command ?? "");
            const { highlightCode } = await import("./highlight");
            const lines = highlightCode(cmd, "sh");
            const shown = summary ? 40 : 12;
            header.push(...lines.slice(0, shown).map((l) => "  " + l));
            if (lines.length > shown) {
                header.push(theme.subtle(`  … +${lines.length - shown} lines`));
                hiddenNote = ` (command is ${lines.length} lines; showing first ${shown})`;
            }
            if (input.description) header.push(theme.muted(`  ${input.description}`));
            if (req.secrets?.length) header.push(theme.warning(`  It gets ${req.secrets.map((n) => `$${n}`).join(", ")} in its environment.`));
            const hosts = Array.isArray(input.allowedHosts) ? input.allowedHosts.map(String) : [];
            if (decision.sandbox && hosts.length) header.push(theme.muted(`  Sandboxed, with network access to ${hosts.join(", ")}`));
            if (!decision.dangerous && suggestions.length) {
                const label = suggestions.map((s) => s.replace(/^Bash\((.*?)(:\*)?\)$/, "$1")).join(", ");
                items.push({ label: `Yes, and don't ask again for ${bold(redact(label))} commands in ${bold(projectName)}`, value: "always" });
            }
        } else if (tool.category === "edit") {
            const path = toolPath(tool.name, input) ?? "";
            const asked = toolPath(tool.name, req.input) ?? "";
            const exists = (await import("fs")).existsSync(asked.startsWith("/") ? asked : join(this.toolState.cwd, asked));
            title = tool.name === "Write" ? (exists ? "Overwrite file" : "Create file") : tool.name === "NotebookEdit" ? "Edit notebook" : "Edit file";
            header.push(bold(displayPath(path.startsWith("/") ? path : join(this.toolState.cwd, path), this.cwd)));
            if (preview?.summary) header.push(theme.muted(preview.summary));
            const diff = preview?.diff;
            if (diff) {
                const room = Math.max(6, termRows() - 16);
                const body = diff.before ? renderDiff(diff.path, diff.before, diff.after, cols - 8, { maxLines: room }) : renderFilePreview(diff.path, diff.after, cols - 8, room);
                const hidden = hidesChange(req.preview!.diff!.before, req.preview!.diff!.after);
                // Not "(no changes)" where all that changes is hidden.
                if (!hidden || diff.before !== diff.after) header.push("", ...body);
                if (hidden) header.push("", theme.warning(HIDDEN_CHANGE));
            }
            if (decision.offerAcceptEdits) items.push({ label: `Yes, allow all edits during this session ${theme.muted("(shift+tab)")}`, value: "session-edits" });
            else if (suggestions.length) items.push({ label: `Yes, and allow edits in ${bold(redact(suggestions[0]!).replace(/^Edit\(\/?(.*?)\/\*\*\)$/, "$1"))} this session`, value: "always" });
        } else if (tool.category === "read") {
            title = "Read outside the workspace";
            header.push(bold(toolPath(tool.name, input) ?? ""));
            if (suggestions.length) items.push({ label: `Yes, and allow reading from ${bold(redact(suggestions[0]!).replace(/^Read\(\/?(.*?)\/\*\*\)$/, "$1"))} this session`, value: "always" });
        } else if (tool.name === "WebFetch") {
            title = "Fetch web page";
            header.push(bold(String(input.url ?? "")));
            if (input.prompt) header.push(theme.muted(String(input.prompt).slice(0, 200)));
            if (suggestions.length) items.push({ label: `Yes, and don't ask again for ${bold(redact(suggestions[0]!).replace(/^WebFetch\(domain:(.*)\)$/, "$1"))}`, value: "always" });
        } else if (SIMULATOR_TOOL_HEADINGS[tool.name]) {
            title = SIMULATOR_TOOL_HEADINGS[tool.name]!;
            header.push(bold(preview?.summary ?? askedTitle!));
        } else if (COMPUTER_TOOL_HEADINGS[tool.name]) {
            title = COMPUTER_TOOL_HEADINGS[tool.name]!;
            header.push(bold(preview?.summary ?? askedTitle!));
            if (preview?.body) header.push("", ...preview.body.split("\n").slice(0, 12).map((l) => "  " + l));
            if (suggestions.length && decision.grant) items.push({ label: `Yes, and don't ask again for ${bold(decision.grant.label)} in ${bold(projectName)}`, value: "always" });
        } else if (BROWSER_TOOL_HEADINGS[tool.name]) {
            title = BROWSER_TOOL_HEADINGS[tool.name]!;
            header.push(bold(tool.name === "BrowserNavigate" ? String(input.url ?? "") : askedTitle!));
            if (preview?.summary && tool.name !== "BrowserNavigate") header.push(theme.muted(preview.summary));
            if (preview?.body) header.push("", ...preview.body.split("\n").slice(0, 12).map((l) => "  " + l));
            if (suggestions.length) items.push({ label: tool.name === "BrowserNavigate" ? `Yes, and don't ask again for ${bold(redact(suggestions[0]!).replace(/^WebFetch\(domain:(.*)\)$/, "$1"))}` : `Yes, and don't ask again for ${bold(tool.name)} in ${bold(projectName)}`, value: "always" });
        } else if (GIT_TOOL_HEADINGS[tool.name] ?? GITHUB_TOOL_HEADINGS[tool.name]) {
            title = (GIT_TOOL_HEADINGS[tool.name] ?? GITHUB_TOOL_HEADINGS[tool.name])!;
            if (preview?.summary) header.push(theme.muted(preview.summary));
            const body = (preview?.body ?? "").split("\n");
            if (preview?.body) header.push("", ...body.slice(0, 16).map((l) => "  " + l));
            if (body.length > 16) header.push(theme.subtle(`  … +${body.length - 16} lines`));
            if (suggestions.length) items.push({ label: `Yes, and don't ask again for ${bold(tool.name)} in ${bold(projectName)}`, value: "always" });
        } else if (tool.category === "mcp") {
            title = "MCP tool";
            header.push(bold(askedTitle!));
            const args = JSON.stringify(input, null, 2).split("\n");
            header.push(...args.slice(0, 12).map((l) => theme.muted("  " + l)));
            if (args.length > 12) header.push(theme.subtle(`  … +${args.length - 12} lines`));
            if (suggestions.length) items.push({ label: `Yes, and don't ask again for ${bold(redact(tool.name))} in ${bold(projectName)}`, value: "always" });
        } else {
            header.push(bold(askedTitle!));
        }
        if (decision.dangerous) header.unshift(theme.error(`⚠ ${reason ?? "This action is potentially destructive."}`), "");
        else if (reason && !isShellTool(tool.name)) header.push("", theme.muted(reason));
        if (classifierReason) header.push("", theme.autoMode(`Auto mode asked you because: ${classifierReason}`));
        // What it does in a line, above the command, marked as the model's.
        if (summary) header.unshift(theme.muted("AI summary: ") + bold(summary) + (hiddenNote ? theme.warning(hiddenNote) : ""), "");
        header.push("", "Do you want to proceed?");
        items.push({ label: `No, and tell ${APP_TITLE} what to do differently ${theme.muted("(esc)")}`, value: "no" });
        // Its sub-agent was stopped while this was put together.
        if (req.signal?.aborted) return { allow: false };

        const d = new SelectDialog<Choice>({
            title,
            header,
            items,
            numbers: true,
            color: decision.dangerous ? theme.error : theme.permission,
            hint: "↑↓ enter to choose · esc to decline",
            onExtraKey: (k, dlg) => {
                if (k.name === "tab" && k.shift && items.some((i) => i.value === "session-edits")) {
                    dlg.choose("session-edits");
                    return true;
                }
                return false;
            },
        });
        void this.notifier.notify("permission");
        // Withdrawn when its sub-agent is stopped.
        const withdraw = () => d.cancel();
        req.signal?.addEventListener("abort", withdraw, { once: true });
        const choice = (await this.showDialog(d).finally(() => req.signal?.removeEventListener("abort", withdraw))) as Choice | undefined;
        if (req.signal?.aborted) return { allow: false };
        // Ctrl+C on the turn closes every prompt, a background sub-agent's too: that's no answer to it.
        if (choice === undefined && this.abort?.signal.aborted) return { allow: false, unanswered: true };
        switch (choice) {
            case "yes":
                return { allow: true };
            case "session":
                return { allow: true, grant: true };
            case "always":
                return { allow: true, rules: suggestions, scope: tool.category === "read" || tool.category === "edit" ? "session" : "local" };
            case "session-edits":
                return { allow: true, setMode: "acceptEdits" };
            default:
                return { allow: false };
        }
    }

    /** A masked prompt; the value goes back to the tool and is never printed. */
    private async requestSecret(name: string, purpose: string, signal: AbortSignal): Promise<string | undefined> {
        if (signal.aborted) return undefined;
        const d = new InputDialog({
            title: `The agent asks for a secret: ${name}`,
            header: [redact(purpose), theme.muted(`Only this session's shell commands see the value, as $${name}; the agent gets its name.`)],
            secret: true,
            exact: true,
            placeholder: "Type or paste the value (input is hidden)",
            color: theme.info,
            hint: "enter to provide · esc to decline",
            validate: (v) => secretValueError(v, name),
        });
        void this.notifier.notify("question");
        const withdraw = () => d.cancel();
        signal.addEventListener("abort", withdraw, { once: true });
        const value = await this.showDialog(d).finally(() => signal.removeEventListener("abort", withdraw));
        return signal.aborted ? undefined : value;
    }

    /** The servers' manager behind the server tools, as `cavvy servers` uses it; loaded with the first call. */
    private serverSetup(): ServerSetup {
        let made: Promise<ServerSetup> | undefined;
        const real = () =>
            (made ??= Promise.all([import("../servers/agent-setup"), import("../servers/manager")]).then(([setup, { ServerLinks }]) => {
                const links = new ServerLinks();
                return setup.serverSetup({ links: async () => links, settings: () => this.settings });
            }));
        return {
            get: async (name) => (await real()).get(name),
            names: async () => (await real()).names(),
            hasKey: async (name) => (await real()).hasKey(name),
            makeKey: async (name) => (await real()).makeKey(name),
            copy: async (name) => (await real()).copy(name),
            add: async (spec, o) => (await real()).add(spec, o),
            remove: async (name, o) => (await real()).remove(name, o),
        };
    }

    /** Before something that spends money or can't be taken back: asked whatever the mode. Esc, or the turn stopping, is a no. */
    private async confirm(req: ConfirmRequest, signal: AbortSignal): Promise<"yes" | "other" | "no"> {
        if (signal.aborted) return "no";
        const header = [...(req.facts ?? []).map(([k, v]) => `${theme.muted(k.padEnd(8))} ${redact(v)}`), ...(req.commands ?? []).map((c) => theme.muted(`$ ${redact(c)}`))];
        const items: SelectItem<"yes" | "other" | "no">[] = [{ label: req.yes, value: "yes" }, ...(req.other ? [{ label: req.other, value: "other" as const }] : []), { label: req.no, value: "no" }];
        const d = new SelectDialog<"yes" | "other" | "no">({ title: `${redact(req.title)}?`, header, items, numbers: true, initial: req.danger ? items.length - 1 : 0, color: req.danger ? theme.error : theme.info });
        void this.notifier.notify("question");
        const withdraw = () => d.cancel();
        signal.addEventListener("abort", withdraw, { once: true });
        const r = await this.showDialog(d).finally(() => signal.removeEventListener("abort", withdraw));
        return signal.aborted || r === undefined || Array.isArray(r) ? "no" : r;
    }

    /** A sign-in Cavvy runs (RequestSignIn): its prompt changes in place as the sign-in goes, and closes when it's over. */
    private requestSignIn(req: SignInRequest, signal: AbortSignal): Promise<SignInAnswer> {
        return this.signIns.request(req, signal);
    }

    private signInDialogs = new Map<string, SignInDialog>();
    private signIns = this.newSignIns();

    private newSignIns(): SessionSignIns {
        const away = onServer();
        let ids = 0;
        return new SessionSignIns({
            recipes: () => signInRecipes(this.settings.signIns),
            // An agent CLI signed in here has models to offer.
            machine: async (name, account) => (await import("../servers/sign-in-host")).signInMachine(name, { away, account, signedIn: async (recipe) => { if (recipe.provider) await this.refreshListings(true).catch(() => undefined); } }),
            newId: () => `signin-${++ids}`,
            wakes: () => this.toolState.wakes,
            watchers: () => this.toolState.watchers,
            save: (recipe) => {
                updateSettings("user", this.cwd, (s) => { s.signIns = [...(Array.isArray(s.signIns) ? s.signIns : []).filter((r) => (r as { id?: unknown })?.id !== recipe.id), recipe]; });
                this.reloadSettings();
            },
            cards: {
                show: (id, view) => {
                    let d = this.signInDialogs.get(id);
                    if (!d) {
                        const dialog = (d = new SignInDialog({ act: (a) => this.signIns.act(id, a), open: away ? undefined : (url) => openInBrowser(url), where: away ? "on this server" : undefined }));
                        this.signInDialogs.set(id, dialog);
                        void this.notifier.notify("question");
                        void this.showDialog(dialog);
                    }
                    d.update(view);
                    this.renderLive();
                },
                hide: (id) => {
                    this.signInDialogs.get(id)?.close();
                    this.signInDialogs.delete(id);
                },
            },
        });
    }

    /** The turn stopped on something signed out: its prompt, and once it's signed in the agent carries on (as the GUI does). */
    private offerSignIn(out: { target: string; account: string; advice: string }, unasked = false) {
        const name = findRecipe(out.target, signInRecipes(this.settings.signIns))?.name ?? out.target;
        const why = unasked ? "Something you ran earlier needed it" : "A turn of yours stopped because it wasn't signed in";
        const carryOn = (signedIn: boolean) => signedIn && this.toolState.wakes?.push({ source: "sign-in", key: `sign-in-carry:${out.target}`, label: `Signed in to ${name}`, text: `The user has now signed in to ${name}. ${why}: carry on with what they asked.` });
        void this.signIns.ask({ targets: [{ target: out.target }], account: out.account || undefined }, carryOn, { unlessListed: unasked }).then((r) => {
            if (r === "signed-in") carryOn(true);
            else if (r === "cannot" && out.advice) this.notice(out.advice, "warn");
        });
    }

    /** /sign-in: back to a sign-in that was put off (the one named, or the only one). */
    resumeSignIn(which?: string): string | undefined {
        const waiting = [...(this.toolState.watchers?.values() ?? [])].filter((w) => w.kind === "sign-in");
        if (!waiting.length) return "No sign-in is waiting.";
        const w = which ? waiting.find((x) => x.label.toLowerCase().includes(which.toLowerCase())) : waiting.length === 1 ? waiting[0] : undefined;
        if (!w) return `Which one? ${waiting.map((x) => x.label.replace(/^Sign in to /, "")).join(", ")}`;
        return this.signIns.reopen(w.id) ? undefined : "That sign-in is no longer waiting.";
    }

    /** The session changed under the terminal (/new, /resume): its sign-ins go with it. */
    private dropSignIns() {
        this.signIns.dispose();
        this.signIns = this.newSignIns();
    }

    /** How what MCP servers ask for (forms, sampling) reaches the user outside a tool call: @-mentions, prompts. */
    mcpAsker(): McpAsker {
        return {
            askQuestion: (q, opts, multi) => this.askQuestion(q, opts, multi),
            sample: this.sampler(),
            warn: (m) => this.notice(m, "warn"),
        };
    }

    private async askQuestion(question: string, options: { label: string; description?: string }[], multi: boolean): Promise<string[] | undefined> {
        const OTHER = "\u0000other";
        // A title is one line: the rest (an MCP server's form puts its message and the field on separate lines) goes under it.
        const [title = "", ...more] = redact(question).split("\n");
        const header = more.length ? more.map((l) => theme.muted(l)) : undefined;
        void this.notifier.notify("question");
        if (!options.length) {
            // Nothing to pick from: straight to typing the answer.
            const text = await this.showDialog(new InputDialog({ title, header, placeholder: "Your answer", color: theme.info }));
            return text === undefined ? undefined : [text];
        }
        const items: SelectItem<string>[] = options.map((o) => ({ label: redact(o.label), value: o.label, description: o.description && redact(o.description) }));
        items.push({ label: theme.muted("Type something else…"), value: OTHER });
        const d = new SelectDialog<string>({ title, header, items, multi, numbers: true, color: theme.info });
        const r = await this.showDialog(d);
        if (r === undefined) return undefined;
        const arr = Array.isArray(r) ? r : [r];
        if (arr.includes(OTHER)) {
            const text = await this.showDialog(new InputDialog({ title, header, placeholder: "Your answer", color: theme.info }));
            if (text === undefined) return undefined;
            return [...arr.filter((x) => x !== OTHER), text];
        }
        return arr;
    }

    /** A plan that ended without being asked about (the user went on, or had left plan mode): shown here, above how it ended. */
    private printSkippedPlan(call: ToolCallPart) {
        if (call.name !== "ExitPlanMode") return;
        const plan = call.input?.plan;
        const asked = this.planAsked;
        this.planAsked = false;
        if (asked || typeof plan !== "string" || !plan.trim()) return;
        const text = redact(plan);
        this.screen.print((cols) => ["", `${theme.planMode(BULLET)} ${bold("Plan")}`, ...renderMarkdown(text, cols - 4).map((l) => "  " + l)]);
    }

    /** The plan was asked about (and so shown), until its call ends. */
    private planAsked = false;

    private async approvePlan(plan: string): Promise<{ approved: boolean; mode?: PermissionMode; feedback?: string; unanswered?: boolean }> {
        this.planAsked = true;
        const text = redact(plan);
        this.screen.print((cols) => ["", `${theme.planMode(BULLET)} ${bold("Plan ready for review")}`, ...renderMarkdown(text, cols - 4).map((l) => "  " + l)]);
        type C = "accept" | "manual" | "auto" | "no";
        const d = new SelectDialog<C>({
            title: "Ready to code?",
            header: [theme.muted(`${APP_TITLE} has finished planning. Would you like to proceed?`)],
            items: [
                { label: "Yes, and auto-accept edits", value: "accept" },
                { label: "Yes, and manually approve edits", value: "manual" },
                { label: "Yes, in auto mode", value: "auto" },
                { label: "No, keep planning", value: "no", description: "tell it what to change" },
            ],
            numbers: true,
            color: theme.planMode,
        });
        void this.notifier.notify("plan");
        const c = (await this.showDialog(d)) as C | undefined;
        // Esc keeps planning; Ctrl+C on the turn, or quitting, only closes it.
        if (!c) return { approved: false, ...(this.exiting || this.abort?.signal.aborted ? { unanswered: true } : {}) };
        if (c === "no") {
            const fb = await this.showDialog(new InputDialog({ title: "What should change in the plan?", placeholder: "Feedback for the next revision", color: theme.planMode, multiline: true }));
            return { approved: false, feedback: fb };
        }
        return { approved: true, mode: c === "accept" ? "acceptEdits" : c === "auto" ? "auto" : "default" };
    }

    // -----------------------------------------------------------------------
    // Input

    private onKey(k: Key) {
        const top = this.dialogs[this.dialogs.length - 1];
        // Exiting: only the worktree question takes keys; nothing new may start in the worktree being checked.
        if (this.leaving && !top) {
            if (k.ctrl && k.name === "c") void this.exit(0, { signal: true });
            return;
        }
        if (top) {
            if (k.ctrl && k.name === "c" && this.busy) {
                // cancel the prompt and the turn
                top.cancel();
                this.interrupt();
                return;
            }
            top.onKey(k);
            this.renderLive();
            return;
        }
        this.handleEditorKey(k);
        this.renderLive();
    }

    private interrupt() {
        if (!this.busy) return;
        // Stopped by the user: what watches wake it again only once they send something.
        this.toolState.wakes?.pause();
        this.abort?.abort();
        for (const d of [...this.dialogs, ...this.dialogQueue]) d.cancel();
        this.status = "Interrupting";
    }

    private handleEditorKey(k: Key) {
        const e = this.editor;
        const n = k.name;
        if (this.pendingSubmit && ((k.ctrl && n === "c") || n === "escape")) return this.pendingSubmit.cancel();
        // Ctrl+C and Ctrl+D can't be rebound: they always get you out.
        if (k.ctrl && n === "c") {
            this.dropChord();
            if (this.busy) return this.interrupt();
            if (!e.isEmpty || this.inputMode !== "prompt") {
                e.clear();
                this.inputMode = "prompt";
                return;
            }
            if (Date.now() - this.ctrlCAt < 2000) return void this.exit(0);
            this.ctrlCAt = Date.now();
            this.flash = { text: "Press Ctrl-C again to exit", until: Date.now() + 2000 };
            setTimeout(() => this.renderLive(), 2100);
            return;
        }
        if (k.ctrl && n === "d") {
            this.dropChord();
            if (e.isEmpty && !this.busy) return void this.exit(0);
            return e.del();
        }
        const menu = this.completions();
        // Enter on the / and @ menu takes the suggestion, whatever Enter is bound to.
        if (n === "enter" && menu?.items.length && !k.shift && !k.meta && !k.ctrl && !this.chordHeld.length) return this.applyCompletion(menu, true);
        const stroke = tuiStroke(k);
        if (!stroke) {
            this.flushChord(menu);
            return this.fixedKey(k, menu);
        }
        const r = this.keys.matcher.match(stroke, menu?.items.length ? ["Autocomplete", "Chat", "Global"] : ["Chat", "Global"]);
        if (r.kind === "pending") {
            // A new chord after one that went nowhere: the old one's keys first.
            if (r.abandoned) for (const h of this.chordHeld.splice(0)) this.replayKey(h, menu);
            this.chordHeld.push(k);
            this.flash = { text: `${r.keys.replace(/ctrl\+enter/g, "ctrl+j")} … (waiting for the next key)`, until: Date.now() + CHORD_TIMEOUT_MS };
            const token = ++this.chordToken;
            // A chord left unfinished: its keys do what they'd do on their own.
            setTimeout(() => {
                if (token !== this.chordToken || this.keys.matcher.waiting) return;
                // A dialog opened meanwhile: its keys aren't typed into the prompt behind it.
                if (this.dialogs.length) return this.dropChord();
                this.flushChord(this.completions());
                this.renderLive();
            }, CHORD_TIMEOUT_MS + 20);
            return;
        }
        const held = this.chordHeld.splice(0);
        if (held.length) this.flash = undefined;
        if (r.abandoned) for (const h of held) this.replayKey(h, menu);
        if (r.kind === "action") return this.runKeyAction(r.action, k, this.completions());
        // Unbinding takes away an action, not the key's editing meaning (a GUI-only null can't break the prompt).
        return this.fixedKey(k, held.length ? this.completions() : menu, r.kind === "none" && r.unbound);
    }

    /** The keys of an unfinished chord, as they'd be on their own. */
    private flushChord(menu: ReturnType<App["completions"]>) {
        const held = this.chordHeld.splice(0);
        this.keys.matcher.reset();
        this.chordToken++;
        if (held.length && this.flash?.text.endsWith("(waiting for the next key)")) this.flash = undefined;
        for (const h of held) this.replayKey(h, menu);
    }

    /**
     * A key of a chord that went nowhere, on its own: its editing meaning, and
     * the steer-or-queue key still sends (as it did before it was bindable), unless unbound.
     */
    private replayKey(k: Key, menu: ReturnType<App["completions"]>) {
        const stroke = tuiStroke(k);
        const contexts = menu?.items.length ? (["Autocomplete", "Chat", "Global"] as const) : (["Chat", "Global"] as const);
        const id = stroke && strokeId(stroke);
        const own = id ? contexts.map((c) => this.keys.keymap.table.get(c)?.get(id)).find((a) => a !== undefined) : undefined;
        if (own === "chat:submitOtherWay") return this.runKeyAction(own, k, menu);
        return this.fixedKey(k, menu, own === null);
    }

    private dropChord() {
        if (!this.chordHeld.length) return;
        this.chordHeld = [];
        this.keys.matcher.reset();
        this.chordToken++;
        this.flash = undefined;
    }

    /** What a bound action does in the input box. */
    private runKeyAction(action: string, k: Key, menu: ReturnType<App["completions"]>) {
        const e = this.editor;
        const items = menu?.items.length ? menu : undefined;
        switch (action) {
            case "autocomplete:accept":
                return items && this.applyCompletion(items, false);
            case "autocomplete:dismiss":
                return void (this.menuHiddenFor = e.text);
            case "autocomplete:previous":
                return void (items && (this.menuIndex = (this.menuIndex - 1 + items.items.length) % items.items.length));
            case "autocomplete:next":
                return void (items && (this.menuIndex = (this.menuIndex + 1) % items.items.length));
            case "chat:submit":
                // Enter on an open menu takes the suggestion (and runs a command).
                if (items) return this.applyCompletion(items, true);
                if (e.text.endsWith("\\") && e.cursor === e.text.length) {
                    e.backspace();
                    return e.insert("\n");
                }
                return void this.submit();
            case "chat:newline":
                return e.insert("\n");
            case "chat:submitOtherWay":
                // Only while a turn runs, for a prompt with something in it; otherwise the key is as if unbound.
                if (this.busy && this.inputMode === "prompt" && e.text.trim()) return void this.submit(true);
                return this.fixedKey(k, menu);
            case "chat:cancel":
                return this.escapeKey();
            case "chat:cycleMode":
                return this.cycleMode();
            case "chat:externalEditor":
                return void this.externalEditor();
            case "chat:imagePaste":
                return void this.pasteClipboardImage();
            case "chat:undo":
                return e.undo();
            case "chat:stash":
                return this.stash();
            case "history:previous":
                // The arrow moves between the lines of a long prompt first.
                if (k.name === "up" && !k.ctrl && !k.meta && e.up()) return;
                if (e.historyPrev()) this.syncModeFromHistory();
                return;
            case "history:next":
                if (k.name === "down" && !k.ctrl && !k.meta && e.down()) return;
                if (e.historyNext()) this.syncModeFromHistory();
                return;
            case "app:toggleTranscript":
                this.verbose = !this.verbose;
                this.flash = { text: `Verbose output ${this.verbose ? "on" : "off"}`, until: Date.now() + 1500 };
                return;
            case "app:toggleTodos":
                this.showTodos = !this.showTodos;
                return;
            case "app:redraw":
                return this.screen.clearScreen();
        }
    }

    /** The stash key: the prompt is put away (with its ! or # mode) on top of the others; with nothing typed, the newest comes back. Nothing else brings one back: not a send. */
    private stash() {
        const e = this.editor;
        if (e.isEmpty) return this.takeStash(0);
        const first = !e.stashes.length;
        if (!e.pushStash(this.inputMode === "bash" ? "!" : this.inputMode === "memory" ? "#" : "")) return;
        this.inputMode = "prompt";
        this.menuHiddenFor = undefined;
        this.showHelp = false;
        this.flash = first ? { text: `Stashed · ${this.keys.label("chat:stash") ?? "the stash key"} on an empty prompt brings it back`, until: Date.now() + 3000 } : undefined;
    }

    /** A stashed prompt back in the box, in the mode it was typed in (`i`: which, newest first). What's in the box is stashed in its place. */
    takeStash(i: number) {
        const tag = this.editor.takeStash(i, this.inputMode === "bash" ? "!" : this.inputMode === "memory" ? "#" : "");
        if (tag === undefined) return;
        this.inputMode = tag === "!" ? "bash" : tag === "#" ? "memory" : "prompt";
        this.menuHiddenFor = undefined;
        this.showHelp = false;
        this.flash = undefined;
    }

    private escapeKey() {
        const e = this.editor;
        if (this.busy) {
            // An Esc meant to cancel a queued follow-up must not kill the running turn.
            if (this.queued.length && Date.now() - this.takeBackBlockedAt >= 3000) return this.takeBackQueued();
            this.takeBackBlockedAt = 0;
            return this.interrupt();
        }
        if (this.goal?.pending()) {
            this.toolState.wakes?.pause();
            this.goal.pause("Stopped with esc. It continues after your next message, or /goal resume.");
            this.notice("Goal paused. Send a message or /goal resume to continue; /goal clear removes it.", "warn");
            return;
        }
        if (this.showHelp) return void (this.showHelp = false);
        const again = this.keys.label("chat:cancel") ?? "esc";
        if (Date.now() - this.escAt < 800) {
            this.escAt = 0;
            this.flash = undefined;
            if (!e.isEmpty) {
                e.clear();
                this.inputMode = "prompt";
            } else if (this.inputMode === "prompt") void runCommand(this, "/rewind");
            return;
        }
        this.escAt = Date.now();
        const name = again === "escape" ? "Esc" : again;
        if (!e.isEmpty) this.flash = { text: `${name} again to clear`, until: Date.now() + 800 };
        else if (this.inputMode === "prompt" && rewindTargets(this.session.messages).length) this.flash = { text: `${name} again to rewind`, until: Date.now() + 800 };
    }

    /** Keys that aren't bindings: typing and moving around the input box. */
    private fixedKey(k: Key, menu: ReturnType<App["completions"]>, unbound = false) {
        const e = this.editor;
        const n = k.name;
        if (n === "enter" && menu?.items.length && !k.shift && !k.meta && !k.ctrl) return this.applyCompletion(menu, true);
        // Any other modified Enter nobody unbound adds a line, in terminals that tell them apart.
        if (n === "enter" && (k.shift || k.meta || k.ctrl)) return unbound ? undefined : e.insert("\n");
        if (n === "paste" && k.paste !== undefined) return this.pasteInto(k.paste);
        if (n === "text" && k.text) {
            if (e.isEmpty && this.inputMode === "prompt") {
                if (k.text === "!") return void (this.inputMode = "bash");
                if (k.text === "#") return void (this.inputMode = "memory");
                if (k.text === "?") return void (this.showHelp = !this.showHelp);
            }
            this.showHelp = false;
            return e.insert(k.text);
        }
        if (n === "backspace") {
            if (e.isEmpty && this.inputMode !== "prompt") return void (this.inputMode = "prompt");
            return k.meta || k.ctrl ? e.killWordLeft() : e.backspace();
        }
        if (n === "delete") return k.meta ? e.killWordRight() : e.del();
        if (n === "left" || (k.ctrl && n === "b")) return k.meta || (k.ctrl && n === "left") ? e.wordLeft() : e.left();
        if (n === "right" || (k.ctrl && n === "f")) return k.meta || (k.ctrl && n === "right") ? e.wordRight() : e.right();
        if (k.meta && n === "b") return e.wordLeft();
        if (k.meta && n === "f") return e.wordRight();
        if (k.meta && n === "d") return e.killWordRight();
        if (n === "home" || (k.ctrl && n === "a")) return e.home();
        if (n === "end" || (k.ctrl && n === "e")) return e.end();
        if (k.ctrl && n === "k") return e.killToEnd();
        if (k.ctrl && n === "u") return e.killToStart();
        if (k.ctrl && n === "w") return e.killWordLeft();
        if (k.ctrl && n === "y") return e.yank();
    }

    /** Keybindings problems, shown when the file loads or changes. */
    private reportKeybindings(km: Keymap, status: "start" | "applied" | "kept") {
        if (km.issues.length) {
            const errors = km.issues.filter((i) => i.level === "error").length;
            const warnings = km.issues.length - errors;
            const counts = [errors && `${errors} error${errors === 1 ? "" : "s"}`, warnings && `${warnings} warning${warnings === 1 ? "" : "s"}`].filter(Boolean).join(", ");
            const head = `${status === "kept" ? "Keybindings not reloaded, the last good ones stay" : status === "applied" ? "Keybindings reloaded with problems" : "Problems in your keybindings"} (${counts}): ${displayPath(this.keys.path, this.cwd)}`;
            const color = errors ? theme.error : theme.warning;
            this.screen.print((cols) => [
                ...wrapLine(head, cols - 6).map((l, i) => (i === 0 ? "  ⎿  " : "     ") + color(l)),
                ...km.issues.flatMap((issue) => wrapLine(issue.message, cols - 9).map((l, i) => (i === 0 ? `     ${issue.level === "error" ? theme.error("✘") : theme.warning("!")} ` : "       ") + l)),
            ]);
        } else if (status === "applied") this.notice(`Keybindings reloaded${km.customized.size ? ` (${km.customized.size} customized)` : ""}`);
        this.renderLive();
    }

    private syncModeFromHistory() {
        const t = this.editor.text;
        if (t.startsWith("!")) {
            this.inputMode = "bash";
            this.editor.set(t.slice(1));
        } else if (t.startsWith("#")) {
            this.inputMode = "memory";
            this.editor.set(t.slice(1));
        } else this.inputMode = "prompt";
    }

    cycleMode() {
        this.setMode(nextMode(this.mode, this.bypassAllowed()));
    }

    private async externalEditor() {
        const editor = process.env.VISUAL || process.env.EDITOR || "vi";
        const dir = mkdtempSync(join(tmpdir(), "cavvy-prompt-"));
        const file = join(dir, "prompt.md");
        const exported = this.editor.value();
        const before = this.editor.capture();
        writeFileSync(file, exported);
        await this.screen.suspend(() => {
            spawnSync(["sh", "-c", `${editor} "$1"`, "sh", file], { stdio: ["inherit", "inherit", "inherit"], env: childEnv() });
        });
        try {
            const saved = readFileSync(file, "utf-8");
            const text = saved.replace(/\n$/, "");
            // Saved unchanged (editors may add a final newline): the draft keeps its attachments and collapsed pastes exactly as they were.
            if (saved !== exported && text !== exported) this.editor.setEdited(text, before);
        } catch {
            // ignore
        }
        rmSync(dir, { recursive: true, force: true });
        this.renderLive();
    }

    // -----------------------------------------------------------------------
    // Images in the prompt

    /**
     * A paste of image paths becomes placeholders right away, in paste order,
     * and the files are read now: a dragged screenshot thumbnail is gone by
     * the time the prompt is sent. Anything else is pasted exactly as it came.
     */
    private pasteInto(text: string) {
        const e = this.editor;
        const guard = (p: string) => this.checker.userReadRefusal(p, { sensitive: true });
        const plan = e.secret || this.inputMode !== "prompt" ? undefined : planPaste(text, this.cwd, guard);
        for (const n of plan?.notices ?? []) this.notice(n, "warn");
        if (!plan?.files.length) return e.paste(text);
        plan.files.forEach((f, i) => {
            if (i > 0) e.insert(" ");
            this.attach(loadImageFile(f.path, guard, this.imagePrep), f.raw);
        });
        e.insert(" ");
    }

    /**
     * Reserve a placeholder where the cursor is and fill it when the image is
     * ready. It's tied to that placeholder: if the prompt went without it, the
     * image goes nowhere. On failure the placeholder becomes `fallback`.
     */
    private attach(work: Promise<Prepared | undefined>, fallback = "", onMissing?: () => void) {
        const uid = this.editor.reserveImage();
        const done = work
            .catch((err): Prepared => ({ error: `Couldn't attach the image: ${(err as Error).message}` }))
            .then((r) => {
                // A prompt waiting for this image holds its own copy of the placeholder.
                const d = this.pendingSubmit?.draft.attachments.has(uid) ? this.pendingSubmit.draft : undefined;
                if (!r) {
                    this.editor.dropImage(uid);
                    if (d) withoutImage(d, uid);
                    onMissing?.();
                } else if ("error" in r) {
                    this.editor.dropImage(uid, fallback);
                    if (d) withoutImage(d, uid, fallback);
                    this.notice(r.error, "warn");
                } else {
                    const waiting = d?.attachments.get(uid);
                    if (waiting) waiting.image = r.image;
                    if (this.editor.resolveImage(uid, r.image) || waiting) this.warnImageInput(r.image);
                }
                this.renderLive();
            })
            .finally(() => this.preparing.delete(uid));
        this.preparing.set(uid, done);
        this.renderLive();
    }

    private warnImageInput(img: NamedImage) {
        const info = this.session.model ? resolveModelInfo(this.session.model) : undefined;
        if (info?.supportsImages === false) this.notice(`${info.id} can't read images, so ${img.name} won't be seen. Pick a model with image input via /model.`, "warn");
    }

    /** Ctrl+V: attach the clipboard's image, if there is one (text pastes arrive as terminal paste events). */
    private pasteClipboardImage() {
        if (this.editor.secret || this.inputMode !== "prompt") return;
        const prep = this.imagePrep;
        const work = readClipboardImage(prep.run, prep.platform).then((png) => (png ? prepareImage("clipboard.png", png, prep) : undefined));
        this.attach(work, "", () => {
            this.flash = { text: "No image on the clipboard", until: Date.now() + 1500 };
        });
    }

    /**
     * Wait (briefly) for a sent draft's images still being prepared; ones that
     * don't make it are dropped with a notice. False when Ctrl+C or Esc
     * cancelled the send meanwhile. Images pasted into the editor meanwhile
     * belong to the next prompt and aren't touched.
     */
    private async settleImages(draft: Draft, pending: { uid: number; n: number }[]): Promise<boolean> {
        const waits = pending.map((p) => this.preparing.get(p.uid)).filter((w): w is Promise<void> => w !== undefined);
        let timer: ReturnType<typeof setTimeout> | undefined;
        let cancel!: () => void;
        const cancelled = new Promise<"cancelled">((r) => (cancel = () => r("cancelled")));
        this.pendingSubmit = { draft, cancel };
        // A running turn owns the status line.
        const own = !this.busy;
        if (own) this.status = "Preparing images (esc to cancel)";
        this.renderLive();
        const how = await Promise.race([Promise.all(waits), new Promise((r) => (timer = setTimeout(r, this.attachWaitMs))), cancelled]);
        clearTimeout(timer);
        this.pendingSubmit = undefined;
        if (own && !this.busy) this.status = undefined;
        if (how === "cancelled") {
            this.cancelSubmit(draft);
            return false;
        }
        for (const p of pending) {
            const a = draft.attachments.get(p.uid);
            if (!a || a.image) continue;
            withoutImage(draft, p.uid);
            this.editor.dropImage(p.uid);
            this.notice(`Image #${p.n} wasn't ready in time, so it was left out.`, "warn");
        }
        return true;
    }

    /** Nothing goes out. The draft comes back unless something new has been typed, which is never replaced. */
    private cancelSubmit(draft: Draft) {
        if (this.editor.isEmpty && this.inputMode === "prompt") {
            this.editor.restore([draft]);
            this.flash = { text: "Not sent; your prompt is back", until: Date.now() + 2000 };
        } else this.notice("Not sent. What you've typed since stays; the cancelled prompt is in history (↑).", "warn");
        this.renderLive();
    }

    // -----------------------------------------------------------------------
    // Completion menu

    private completions(): { items: { label: string; description?: string; insert: string; start: number; end: number; run?: boolean }[] } | undefined {
        if (this.dialogs.length || this.inputMode !== "prompt") return undefined;
        const e = this.editor;
        if (this.menuHiddenFor === e.text) return undefined;
        const tok = e.tokenAtCursor();
        if (e.text.startsWith("/") && tok.start === 0 && !e.text.includes(" ")) {
            const q = e.text.slice(1).toLowerCase();
            // The CLI's own commands too, once it has listed them, as the desktop app's menu has (Codex's are skills: in $).
            const listed = commandList(this);
            const taken = new Set(listed.flatMap((c) => [c.name, ...(c.aliases ?? [])]));
            const provider = this.model?.provider;
            const own: Pick<Command, "name" | "description" | "args" | "aliases">[] =
                provider && baseCli(provider) !== "codex" && this.cliCommands?.provider === provider
                    ? [...this.cliCommands.names].filter((n) => !taken.has(n)).map((n) => ({ name: n, description: `${getProvider(provider)?.name ?? provider}'s own command` }))
                    : [];
            const items = [...listed, ...own]
                .filter((c) => c.name.startsWith(q) || (q.length > 1 && c.name.includes(q)) || c.aliases?.some((a) => a.startsWith(q)))
                .sort((a, b) => Number(!a.name.startsWith(q)) - Number(!b.name.startsWith(q)) || a.name.localeCompare(b.name))
                .slice(0, 8)
                .map((c) => ({ label: "/" + c.name + (c.args ? " " + theme.subtle(c.args) : ""), description: c.description, insert: "/" + c.name + (c.args ? " " : ""), start: 0, end: e.text.length, run: !c.args }));
            if (items.length === 1 && items[0]!.insert.trim() === e.text.trim()) return { items: [] };
            if (this.menuIndex >= items.length) this.menuIndex = 0;
            return { items };
        }
        if (/^\$[a-zA-Z0-9:_-]*$/.test(tok.text) && !/[A-Z]/.test(tok.text)) {
            const q = tok.text.slice(1);
            // Codex's own skills too, once it has listed them.
            const cli = this.cliCommands && baseCli(this.cliCommands.provider) === "codex" && baseCli(this.model?.provider) === "codex" ? [...this.cliCommands.names].filter((n) => !this.skills.some((s) => s.name === n)).map((n) => ({ name: n, description: "Codex's own skill", userInvocable: true })) : [];
            const found = [...this.skills, ...cli]
                .filter((s) => s.userInvocable && (s.name.startsWith(q) || (q.length > 1 && s.name.includes(q))))
                .sort((a, b) => Number(!a.name.startsWith(q)) - Number(!b.name.startsWith(q)) || a.name.localeCompare(b.name))
                .slice(0, 8);
            if (found.length === 1 && found[0]!.name === q) return { items: [] };
            if (this.menuIndex >= found.length) this.menuIndex = 0;
            return { items: found.map((s) => ({ label: "$" + s.name, description: s.description, insert: `$${s.name} `, start: tok.start, end: e.cursor })) };
        }
        if (tok.text.startsWith("@") && tok.text.length >= 1) {
            const q = tok.text.slice(1).replace(/^"/, "");
            // MCP resources first when the query names a server ("github:"), else after a few files.
            const resources = searchResources(this.mcp.resourceList(), q, 8).map((r) => ({ label: `@${r.server}:${r.uri}`, description: r.title ?? (r.name !== r.uri ? r.name : r.description), insert: `@${r.mention} `, start: tok.start, end: e.cursor }));
            const files = this.files.search(q, 8).map((p) => ({ label: "@" + p, insert: "@" + (p.includes(" ") ? `"${p}"` : p) + (p.endsWith("/") ? "" : " "), start: tok.start, end: e.cursor }));
            const items = (q.includes(":") ? [...resources, ...files] : [...files.slice(0, Math.max(4, 8 - resources.length)), ...resources]).slice(0, 8);
            if (this.menuIndex >= items.length) this.menuIndex = 0;
            return { items };
        }
        return undefined;
    }

    private applyCompletion(menu: NonNullable<ReturnType<App["completions"]>>, enter: boolean) {
        const item = menu.items[this.menuIndex] ?? menu.items[0];
        if (!item) return;
        this.editor.replaceRange(item.start, item.end, item.insert);
        this.menuIndex = 0;
        if (enter && item.run) void this.submit();
    }

    // -----------------------------------------------------------------------
    // Submitting

    /** `opposite`: the steer-or-queue key (Tab) while working, the other of steer and queue for this message. */
    private async submit(opposite = false) {
        if (this.pendingSubmit) {
            this.flash = { text: "Still preparing images for the last prompt (esc cancels it)", until: Date.now() + 2000 };
            return;
        }
        const mode = this.inputMode;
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
        const histEntry = (mode === "bash" ? "!" : mode === "memory" ? "#" : "") + text;
        this.editor.pushHistory(histEntry, draft);
        appendPromptHistory(this.cwd, histEntry);
        this.editor.clear();
        this.inputMode = "prompt";
        this.showHelp = false;
        this.renderLive();
        if (mode === "bash") return this.runBashMode(text);
        if (mode === "memory") return this.addMemory(text);
        if (pending.length) {
            if (!(await this.settleImages(draft!, pending))) return;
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
    private joins(d: Draft): boolean {
        return steers(d) && this.backendSteers();
    }

    /** A prompt, or a draft with images, as typed: a command, queued while busy, or a turn. `followUp`: what it does if a turn is running (default: the setting). */
    /** `drained`: one of the messages released for an account (releaseHeld), whose reservation this is. */
    async submitText(input: string | Draft, followUp?: FollowUp, drained = false) {
        const draft: Draft = typeof input === "string" ? { text: input, attachments: new Map() } : input;
        const text = plainText(draft.text);
        if (this.switching) await this.switching.catch(() => undefined);
        if (text.startsWith("/") && !text.startsWith("//")) {
            const handled = await runCommand(this, text, draft);
            if (handled) return;
        }
        // Messages released for an account go first (releaseHeld): this waits behind them.
        if (this.busy || (this.draining && !drained)) {
            // No turn runs yet (only released ones wait to start): it waits its turn rather than steer theirs.
            const q: QueuedDraft = { ...draft, mode: this.busy ? (followUp ?? this.followUp()) : "queue" };
            this.queued.push(q);
            this.queueUpdated();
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
    /** `adopt`: a wake turn its agent CLI started by itself (adoptWake): nothing is sent, the turn takes its events. */
    async startTurn(text: string, opts: { display?: string; kind?: "prompt" | "command" | "wake"; draft?: Draft; extra?: UserContent[]; mentionsIn?: string; wakes?: Wake[]; goal?: boolean; adopt?: BackendWake } = {}) {
        if (!this.agent) {
            this.notice("No model is selected. Pick one with /model (or add an API key with /login).", "error");
            return;
        }
        // The session's CLI account was removed (#410): nothing is stored or sent. The user's message waits for an
        // account (it's the prompt, or a command that built it); a watch's events go back in their queue.
        const gone = opts.adopt ? undefined : this.needsAccount();
        if (gone) {
            if (opts.wakes) return void this.toolState.wakes?.requeue(opts.wakes);
            if (!opts.goal && !this.scheduledTurn && opts.kind !== "wake") return this.holdForAccount(gone, opts.draft ?? { text: opts.kind === "command" ? (opts.display ?? text) : text, attachments: new Map() });
            return this.notice(`${removedAccountNote(getProvider(gone.provider)?.name ?? gone.provider, gone.id, false)} Use /account.`, "warn");
        }
        // The user's own turn overtakes a pending goal check, and a paused goal picks up after it. A scheduled prompt
        // leaves a paused goal paused; the resume after a usage limit is the exception, as in Claude Code.
        // A watch's events don't either: they aren't the user's.
        if (!opts.goal && opts.kind !== "wake" && this.scheduledTurn !== true) this.goal?.userTurn();
        const goal = this.goal;
        const from = this.session.messageCount;
        // Busy from here on, so prompts typed while MCP servers finish connecting queue up.
        const agent = this.agent;
        this.busy = true;
        // The computer stays awake while it works (src/agent/keep-awake.ts).
        keepAwake.set(this, true);
        // Busy now: what's sent waits behind this turn, and the rest released for an account follows it.
        this.draining = undefined;
        this.idleCompact.disarm();
        // The user's own turn: a resume waiting for the usage limit isn't needed.
        if (!this.scheduledTurn) this.schedules.userSent();
        // What a stop held back may start turns again: this one is the user's.
        if (!this.scheduledTurn && opts.kind !== "wake") this.toolState.wakes?.resume();
        this.scheduledTurn = false;
        const ac = (this.abort = new AbortController());
        this.turnStart = Date.now();
        this.turnTokens = 0;
        this.streamChars = 0;
        this.thinkingNow = false;
        this.lastEventAt = this.turnStart;
        this.agentWork = true;
        this.verb = SPINNER_VERBS[Math.floor(Math.random() * SPINNER_VERBS.length)]!;
        this.status = undefined;
        this.startTicker();
        let reason: TurnEndReason | undefined;
        try {
            if (opts.kind === "wake") this.printWake(opts.display ?? "");
            else this.printUser(opts.display ?? text);
            const images = opts.draft ? imagesIn(opts.draft.text, opts.draft.attachments) : [];
            if (images.length) this.screen.print((cols) => wrapLine(theme.subtle(`  ⎿  ${images.map((im, i) => `Image ${i + 1}: ${im.name} (${formatBytes(im.bytes)})`).join(", ")}`), cols - 2));
            if (!this.session.meta.system) await this.freezeSystemPrompt(ac.signal);
            if (ac.signal.aborted) {
                // Nothing was sent: events go back in their queue; a message back in the prompt rather than dropped.
                if (opts.wakes) this.toolState.wakes?.requeue(opts.wakes);
                // The CLI's own turn goes on without it: nothing is put back.
                else if (!opts.adopt) {
                    this.screen.print(theme.error(`  ⎿  Interrupted before sending; your message is back in the prompt.`));
                    this.queued.unshift({ ...(opts.draft ?? { text: opts.kind === "command" ? (opts.display ?? text) : text, attachments: new Map() }), mode: "queue" });
                }
            } else {
                const roots = [this.cwd, ...(this.settings.permissions?.additionalDirectories ?? [])];
                // $name brings that skill's instructions along; the transcript keeps what was typed.
                const skills = opts.kind === "command" || opts.kind === "wake" ? [] : skillMentions(text, this.skills);
                // Claude Code and Codex are sent the $name, and load the skill themselves.
                const sent = skills.length && !cliRunsSkills(agent.model.provider) ? withSkills(text, skills) : text;
                // A wake quotes outside text (PR comments): its @words are not files or MCP resources to attach.
                const scan = opts.kind === "wake" ? "" : (opts.mentionsIn ?? text);
                const { parts, attached, notices } = opts.kind === "wake" ? { parts: [{ type: "text" as const, text }], attached: [], notices: [] } : await expandMentions(scan, this.toolState, roots, this.checker, { prepare: this.imagePrep });
                parts[0] = { type: "text", text: sent };
                if (skills.length) this.notice(`Using ${skills.length === 1 ? "skill" : "skills"} ${skills.map((sk) => sk.name).join(", ")}`);
                const res = await expandMcpMentions(scan, this.mcp, this.mcpAsker(), ac.signal);
                parts.push(...res.parts, ...images.map((im) => im.part), ...(opts.extra ?? []));
                attached.push(...res.attached);
                notices.push(...res.notices);
                for (const n of notices) this.notice(n, "warn");
                if (attached.length) this.notice(`Attached ${attached.join(", ")}`);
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
            this.takeBackBlockedAt = 0;
            this.abort = undefined;
            this.stopTicker();
            this.active.clear();
            this.detached.clear();
            this.status = undefined;
            this.renderLive();
        }
        // While a goal keeps going its turns don't each notify: the goal says when it stops (GoalHost.alert).
        if (reason && !(goal?.active && goal.view()?.state !== "paused")) void this.notifier.turnEnded(reason, Date.now() - this.turnStart);
        if (reason) this.schedules.turnEnded(reason, agent.limitStop);
        if (reason === "error" && agent.signedOutStop) this.offerSignIn(agent.signedOutStop);
        // A command in the turn said something isn't signed in, and the agent didn't ask: the user is asked all the same.
        else if (reason === "done" && agent.signedOutUnasked) this.offerSignIn({ target: agent.signedOutUnasked.target, account: "", advice: "" }, true);
        if (ac.signal.aborted) {
            if (goal === this.goal) void goal?.afterTurn("aborted", from, Boolean(opts.goal));
            this.returnQueued();
            // The /goal clear or pause that stopped the turn: now the CLI gets it.
            const after = this.afterStop;
            this.afterStop = undefined;
            if (after) return void (await this.submitText(after));
            // A turn its agent CLI started by itself runs whatever the user stopped: it's taken now.
            if (this.adopts.length) this.wake();
            return this.schedules.poke();
        }
        const next = this.nextQueued();
        if (next === undefined) {
            // Nothing the user typed is waiting: the goal decides whether another turn starts; then a schedule, or
            // events a watch raised meanwhile, can have their turn.
            if (reason && goal === this.goal) await goal?.afterTurn(reason, from, Boolean(opts.goal), this.turnStart);
            if (this.adopts.length) this.wake();
            this.toolState.wakes?.poke();
            this.schedules.poke();
            // Nothing followed it: from here the conversation is idle.
            if (!this.busy) this.idleCompact.arm();
            return;
        }
        this.queued.shift();
        this.queueUpdated();
        await this.submitText(next);
    }

    /** What runs when the turn ends: the first message still waiting. */
    nextQueued(): Draft | undefined {
        return this.queued[0];
    }

    /** Shown, and saved beside the transcript so quitting mid-turn doesn't lose it. */
    private queueUpdated() {
        this.renderLive();
        if (!this.session?.persisted) return;
        const store = (d: QueuedDraft, account?: string): StoredQueued => {
            const images = imagesIn(d.text, d.attachments).map((im) => im.part);
            return { text: plainText(d.text), mode: d.mode, ...(images.length ? { attachments: images } : {}), ...(account ? { account } : {}) };
        };
        // Held for an account, saved as held (#410): reopened, they still wait for one.
        const held = this.heldForAccount;
        const mine = [...(held?.drafts.map((d) => store(d, held.provider)) ?? []), ...this.queued.map((d) => store(d))];
        const kept = this.keptQueue?.id === this.session.meta.id ? this.keptQueue.items : [];
        saveQueue(this.session.path, this.session.meta.id, [...mine, ...kept]);
    }

    /** A session's saved messages with files the terminal can't attach: kept in its file for the app. */
    private keptQueue?: { id: string; items: StoredQueued[] };

    /**
     * Messages that were waiting when Cavvy last closed on this session (it quit mid-turn) come
     * back into the prompt, images too, as an interrupt would have handed them back.
     */
    private restoreSavedQueue() {
        if (!this.session.persisted) return;
        const all = loadQueue(this.session.path, this.session.meta.id);
        // The terminal attaches images only: one with a file (a PDF) stays saved for the app, rather than lose it.
        const fits = all.filter((q) => !q.attachments?.some((a) => a.type !== "image"));
        const kept = all.filter((q) => !fits.includes(q));
        this.keptQueue = { id: this.session.meta.id, items: kept };
        // Held for an account (#410): they stay held, each a message of its own, until one is picked (/account).
        const holding = fits.filter((q) => q.account);
        const saved = fits.filter((q) => !q.account);
        if (holding.length) {
            const provider = holding[0]!.account!;
            this.heldForAccount = { provider, drafts: holding.map((q) => this.draftOf(q)) };
            const cli = getProvider(provider)?.name ?? provider;
            this.notice(`${holding.length === 1 ? "A message waits" : `${holding.length} messages wait`} for an account: the ${cli} account this session used was removed. Pick one with /account to send ${holding.length === 1 ? "it" : "them"}.`, "warn");
        }
        if (!saved.length) {
            if (kept.length) this.notice(kept.length === 1 ? "A message with a file that was waiting when Cavvy closed is still saved: open this session in the app to send it." : `${kept.length} messages with files that were waiting when Cavvy closed are still saved: open this session in the app to send them.`);
            return;
        }
        const e = this.editor;
        const typed = e.text ? e.capture() : undefined;
        e.set("");
        saved.forEach((q, i) => {
            if (i) e.insert("\n");
            this.fillEditor(q);
        });
        if (typed) e.restore([typed]);
        this.queueUpdated();
        const back = saved.length === 1 ? "A message that was waiting when Cavvy closed is back in the prompt." : `${saved.length} messages that were waiting when Cavvy closed are back in the prompt.`;
        this.notice(kept.length ? `${back} ${kept.length === 1 ? "One with a file is" : `${kept.length} with files are`} still saved: open this session in the app to send ${kept.length === 1 ? "it" : "them"}.` : back);
        this.renderLive();
    }

    /** A saved message as a draft of its own (its images attached), made in the editor, which is left as it was. */
    private draftOf(q: StoredQueued): QueuedDraft {
        const e = this.editor;
        const typed = e.text ? e.capture() : undefined;
        e.set("");
        this.fillEditor(q);
        const draft = e.capture();
        e.set("");
        if (typed) e.restore([typed]);
        return { ...draft, mode: q.mode };
    }

    /** A saved message into the editor at the cursor: its text, with each image where its label was. */
    private fillEditor(q: StoredQueued) {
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

    // ---- /queue: what's waiting, with send now, reorder and remove

    /** The queue as it is now (oldest first), and what each will do. */
    queueEntries(): { draft: QueuedDraft; text: string; steering: boolean; canSteer: boolean }[] {
        return this.queued.map((d) => ({ draft: d, text: plainText(d.text), steering: d.mode === "steer" && this.joins(d), canSteer: this.joins(d) }));
    }

    /** "Send now": it steers the running turn instead of waiting for its end. False when it's gone, or can't (images, commands). */
    sendQueuedNow(d: QueuedDraft): "sent" | "gone" | "cant" {
        if (!this.queued.includes(d)) return "gone";
        if (!this.joins(d)) return "cant";
        d.mode = "steer";
        this.queueUpdated();
        this.agent?.queueChanged?.();
        return "sent";
    }

    /** Move it to position `to` (0 runs next). False when it's gone. */
    moveQueued(d: QueuedDraft, to: number): boolean {
        const i = this.queued.indexOf(d);
        if (i < 0) return false;
        this.queued.splice(i, 1);
        this.queued.splice(Math.max(0, Math.min(this.queued.length, to)), 0, d);
        this.queueUpdated();
        return true;
    }

    /** Out of the queue; with `edit`, back into the prompt (ahead of what's typed). False when it's gone. */
    takeOutQueued(d: QueuedDraft, edit: boolean): boolean {
        if (!this.queued.includes(d)) return false;
        this.queued = this.queued.filter((x) => x !== d);
        if (edit) this.editor.restore([d]);
        this.queueUpdated();
        return true;
    }

    /** Events a tool asked to be woken for (a watched PR): a turn of their own when nothing else is going on. */
    private wake() {
        // Looked at again later: the turns a CLI started itself (adopts) are looked for here, not in the
        // WakeQueue, whose poke does nothing without events of its own.
        const again = () => (this.adopts.length ? this.wake() : this.toolState.wakes?.poke());
        // An idle compaction stops: the wake runs on the cache that's still warm, not after a summary nobody asked for.
        if (this.idleCompacting) return void this.yieldIdleCompaction().then(again);
        // Busy or with messages queued, the turn's end looks again.
        if (this.exiting || this.busy || this.queued.length) return;
        // The session's CLI account was removed (#410): nothing runs until the user picks another (releaseForAccount looks again).
        if (this.needsAccount()) return;
        // A model switch, a dialog open, no agent yet, a goal between its turns (it goes first, as with scheduled
        // prompts): look again in a moment.
        if (this.switching || !this.agent || this.dialogs.length || this.goalPending()) {
            setTimeout(again, 1000).unref?.();
            return;
        }
        // A turn an agent CLI started by itself goes first: it's running already, its events held until it's taken.
        const adopt = this.adopts.shift();
        if (adopt) {
            const label = adopt.label?.trim() || `${getProvider(adopt.provider)?.name ?? adopt.provider} reported back`;
            return void this.startTurn(label, { display: label, kind: "wake", adopt });
        }
        // Stopped at the usage limit until it resets: they go with the resume, or with the user's message if that's first.
        if (this.schedules.resuming) return;
        const wakes = this.toolState.wakes!.takeForTurn();
        if (!wakes.length) return;
        void this.startTurn(formatWakes(wakes), { display: wakeDisplay(wakes), kind: "wake", wakes });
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
            await this.runTask("Compacting while idle", (signal) => agent.compact({ auto: true, idle: true, signal }), {
                failed: (message) => this.notice(`Couldn't compact while idle: ${message}. The conversation is unchanged.`, "warn"),
                // Cancelled by a message sent meanwhile: that message runs rather than coming back to the prompt.
                cancelled: () => (this.queued.length || this.idleYielding ? false : undefined),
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
        this.turnStart = Date.now();
        this.turnTokens = 0;
        this.streamChars = 0;
        this.thinkingNow = false;
        this.lastEventAt = this.turnStart;
        this.agentWork = false;
        this.verb = verb;
        this.status = undefined;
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
            this.takeBackBlockedAt = 0;
            this.abort = undefined;
            this.stopTicker();
            this.active.clear();
            this.detached.clear();
            this.renderLive();
            // A task that ended meanwhile: nothing keeps the computer awake now.
            this.persistBackground();
            this.afterTask(ac.signal.aborted && !carryOn);
        }
    }

    /**
     * Queued messages that join the running turn: those sent to steer it, if they
     * can (the host takes text only, so a message with images or a slash command
     * gets a turn of its own). Like a message queued for the turn's end, one of
     * those doesn't hold a steer back: steering is joining the turn now.
     */
    private drainQueued(admit?: (text: string) => Promise<Admitted>): string[] | Promise<Admitted[]> {
        const steering = () => this.queued.filter((d) => d.mode === "steer" && this.joins(d));
        const take = steering();
        if (!take.length) return [];
        return admit ? this.admitQueued(take, admit, steering) : this.steerWith(take);
    }

    /**
     * Their UserPromptSubmit hooks run while they stay queued: an interrupt meanwhile hands them back to the
     * prompt. One a hook blocks comes back now, to change or drop (the hook's warning says why), unless
     * something new has been typed (then it's in history, ↑); the rest go.
     */
    private async admitQueued(take: QueuedDraft[], admit: (text: string) => Promise<Admitted>, steering: () => QueuedDraft[]): Promise<Admitted[]> {
        const blocked: QueuedDraft[] = [];
        const admitted = new Map<QueuedDraft, Admitted>();
        for (const d of take) {
            const a = await admit(plainText(d.text));
            if (a.admission === "stopped") return [];
            if (a.admission === "blocked") blocked.push(d);
            else admitted.set(d, a);
        }
        const back = blocked.filter((d) => this.queued.includes(d));
        if (back.length) {
            this.queued = this.queued.filter((d) => !back.includes(d));
            this.queueUpdated();
            if (this.editor.isEmpty && this.inputMode === "prompt") this.editor.restore(back);
            else {
                for (const d of back) this.editor.pushHistory(plainText(d.text), d);
                this.notice(`What you've typed since stays; the blocked message is in history (↑).`, "warn");
            }
            this.renderLive();
        }
        // One taken back meanwhile (Esc) doesn't go.
        const still = steering();
        const go = take.filter((d) => admitted.has(d) && still.includes(d));
        this.steerWith(go);
        // Each with what its own hooks added (two alike are still two).
        return go.map((d) => admitted.get(d)!);
    }

    private steerWith(take: QueuedDraft[]): string[] {
        if (!take.length) return [];
        this.queued = this.queued.filter((d) => !take.includes(d));
        this.queueUpdated();
        // Steered in while the reply streams (Claude Code takes it at once): what's written so far goes above it.
        if (this.md) this.flushStream();
        const q = take.map((d) => plainText(d.text));
        for (const t of q) this.printUser(t);
        return q;
    }

    /**
     * Steered in, but the CLI never took them (AgentHost.unsteered; Esc withdrew them, maybe after the next run
     * started): back in the prompt, after what's typed, as handed over (words only: a message with images never
     * steers here). Returns `ids`, all handed back.
     */
    private unsteered(texts: string[], ids: number[] = []): number[] {
        const back = texts.filter((t) => t.trim()).map((text) => ({ text, attachments: new Map() }));
        if (!back.length) return ids;
        const e = this.editor;
        const prefix = this.inputMode === "bash" ? "!" : this.inputMode === "memory" ? "#" : "";
        if (e.text && prefix) e.set(prefix + e.text);
        this.inputMode = "prompt";
        // A command being typed would take them as its arguments: they wait in history (↑) instead.
        const command = isCommand(e.value());
        if (command) for (const d of back) e.pushHistory(d.text, d);
        else e.restore(back, true);
        this.notice(`Not taken before the stop, so not sent: back ${command ? "in history (↑)" : "in the prompt"}.`, "info");
        this.renderLive();
        return ids;
    }

    /** Messages typed during a task run next; after a cancel they go back to the prompt. */
    private afterTask(cancelled: boolean) {
        if (!this.queued.length) {
            this.toolState.wakes?.poke();
            // After the caller (a command like /compact) has finished, as below.
            setTimeout(() => this.schedules.poke(), 0);
            return;
        }
        if (cancelled) return this.returnQueued();
        const next = this.queued.shift()!;
        this.queueUpdated();
        // After the caller (a command like /compact) has finished.
        setTimeout(() => void this.submitText(next), 0);
    }

    /**
     * Esc while busy: the latest queued message comes back to the prompt, one per press. A slash
     * command can't share the prompt with other text (it would take that text as its arguments),
     * so with a draft in the way it stays queued and the next Esc interrupts.
     */
    private takeBackQueued() {
        const last = this.queued.at(-1)!;
        const e = this.editor;
        const prefix = this.inputMode === "bash" ? "!" : this.inputMode === "memory" ? "#" : "";
        const draft = e.text ? prefix + e.text : "";
        // A long paste shows as a placeholder; what it holds decides whether the draft is a command.
        if (draft && (isCommand(plainText(last.text)) || isCommand(prefix + e.value()))) {
            this.takeBackBlockedAt = Date.now();
            this.flash = { text: "Clear the prompt to take back the queued command · Esc again to interrupt", until: this.takeBackBlockedAt + 3000 };
            return this.renderLive();
        }
        this.queued.pop();
        this.queueUpdated();
        const cursor = e.cursor;
        if (draft && prefix) e.set(draft);
        // The queued message's images come back with it, ahead of the draft; the cursor stays where it was in the draft.
        e.restore([last]);
        if (draft) e.cursor = last.text.length + 1 + prefix.length + cursor;
        this.inputMode = "prompt";
        const left = this.queued.length;
        this.flash = { text: `Queued message moved back to the prompt · Esc again ${left ? `for the next (${left} more)` : "to interrupt"}`, until: Date.now() + 3000 };
        this.renderLive();
    }

    /**
     * After an interrupt, unsent messages go back to the prompt, ahead of anything being typed,
     * instead of running. A slash command can't share the prompt (it would take the rest as its
     * arguments), so unless it's all there is, it goes to the history (↑) instead.
     */
    private returnQueued() {
        if (!this.queued.length) return;
        const prefix = this.inputMode === "bash" ? "!" : this.inputMode === "memory" ? "#" : "";
        const e = this.editor;
        if (e.text && prefix) e.set(prefix + e.text);
        // The queue owns its images, so they come back whatever the editor's undo history has dropped.
        const queued = this.queued;
        this.queued = [];
        this.queueUpdated();
        this.inputMode = "prompt";
        // Each draft in full (paste placeholders expanded) decides whether it's a command; the prompt
        // keeps showing what's in it as it was (a long paste stays a placeholder) unless it's one.
        const draft = e.text ? e.capture() : undefined;
        const all = [...queued, ...(draft ? [draft] : [])];
        const commands = all.length > 1 ? all.filter((d) => isCommand(plainText(d.text))) : [];
        if (!commands.length) e.restore(queued);
        else {
            for (const c of commands) e.pushHistory(plainText(c.text), c);
            if (draft && commands.includes(draft)) e.set("");
            e.restore(queued.filter((d) => !commands.includes(d)));
            const names = commands.map((c) => truncate(plainText(c.text).replace(/\s+/g, " "), 40));
            this.notice(`Not run: ${names.join(", ")}. ↑ brings ${commands.length === 1 ? "it" : "them"} back.`, "warn");
        }
        this.renderLive();
    }

    async freezeSystemPrompt(signal?: AbortSignal) {
        // Give MCP servers a moment so their instructions make it into the prompt.
        const connecting = () => [...this.mcp.servers.values()].some((s) => s.status === "connecting" || s.status === "pending");
        if (connecting()) {
            this.status = "Connecting MCP servers";
            this.renderLive();
            const until = Date.now() + 5000;
            while (connecting() && Date.now() < until && !signal?.aborted) await new Promise((r) => setTimeout(r, 100));
            this.status = undefined;
        }
        // --append-system-prompt isn't frozen in: the agent adds this run's to every request.
        this.session.setSystem(await buildSystemPrompt({ cwd: this.cwd, model: this.model!, append: this.mcp.instructions() || undefined, signal }));
    }

    private async runBashMode(cmd: string) {
        await this.yieldIdleCompaction();
        if (this.busy) {
            this.notice("Still working on the last request; press esc to interrupt it, then run the command.", "warn");
            if (this.editor.isEmpty) {
                this.editor.set(cmd);
                this.inputMode = "bash";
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
            void this.agent?.cwdChanged(from);
        }
        // Let the model see it next turn.
        const text = `<bash-input>${cmd}</bash-input>\n<bash-stdout>${out.slice(0, 20_000)}</bash-stdout>${res.exitCode ? `\n<bash-exit-code>${res.exitCode}</bash-exit-code>` : ""}`;
        this.agent?.addReminder(`The user ran a shell command themselves (output shown to them):\n${text}`);
        // Still idle after it: the conversation's cache is where the last turn left it.
        if (!this.busy && !this.queued.length) this.idleCompact.arm();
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
        const scope = (await this.showDialog(d)) as S | undefined;
        if (!scope) return;
        const file = addMemoryNote(scope, this.cwd, note);
        this.screen.print(["", `${theme.memoryMode("#")} ${note}`, theme.muted(`  ⎿  Saved to ${displayPath(file, this.cwd)}`)]);
        this.agent?.addReminder(`The user added this to their memory file ${displayPath(file, this.cwd)}; follow it from now on:\n${note}`);
    }

    // -----------------------------------------------------------------------
    // Rendering

    private startTicker() {
        this.stopTicker();
        this.ticker = setInterval(() => {
            this.frame++;
            this.renderLive();
        }, 120);
    }

    private stopTicker() {
        if (this.ticker) clearInterval(this.ticker);
        this.ticker = undefined;
    }

    renderLive() {
        if (this.exiting) return;
        const cols = termCols();
        const rows = termRows();
        // The reply and running tools continue the output; the spinner, prompt and footer stay on the bottom rows.
        const { flow, status } = this.busy ? this.renderActivity(cols, rows) : { flow: [], status: [] };
        const goal = this.goalLine(cols);
        if (goal) status.push(goal);
        const stashed = this.editor.stashes;
        if (stashed.length) {
            const key = this.keys.label("chat:stash");
            const label = `  ⏷ stashed${key ? ` (${key})` : ""}: `;
            const more = stashed.length > 1 ? ` · +${stashed.length - 1} more (/stash)` : "";
            status.push(theme.muted(label + truncate(stashed[0]!, Math.max(8, cols - width(label) - width(more) - 2)) + more));
        }
        const lines = [...flow];
        if (status.length) lines.push("", ...status);
        lines.push("");
        const top = this.dialogs[this.dialogs.length - 1];
        if (top) lines.push(...top.render(cols, Math.max(8, rows - lines.length - 1)));
        else lines.push(...this.renderInput(cols));
        this.screen.setLive(lines, flow.length);
        // Back at the plain prompt (a turn ended, a dialog closed): what was shown meanwhile is gone,
        // so bring the output back down to the prompt.
        const idle = !this.busy && !this.dialogs.length;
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
        if (this.md) {
            const pend = this.md.pending();
            const shown = pend.slice(-Math.max(3, Math.floor(rows / 2)));
            block(
                shown.map((l, i) => (this.mdLines === 0 && i === 0 && pend.length === shown.length ? `${BULLET} ` : "  ") + l),
                this.mdLines > 0,
            );
        }
        if (this.thinking && this.shouldShowThinking() && !this.md) {
            const tl = thinkingLines(this.thinking.trim(), cols).slice(-3);
            block(tl.map((l, i) => (i === 0 ? theme.muted("✻ ") : "  ") + italic(theme.muted(l))));
        }
        for (const [, r] of this.receiving) {
            block([`${theme.muted(BULLET)} ${bold(redact(r.name))} ${theme.muted(r.chars ? `writing… ${formatTokens(r.chars)} chars` : "preparing…")}`]);
        }
        const progressLines = rows >= 36 ? 8 : 4;
        for (const a of [...this.active.values(), ...this.detached.values()]) {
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
        const waitingForUser = this.dialogs.length > 0;
        const elapsed = formatDuration(Date.now() - this.turnStart);
        const tokens = this.turnTokens + Math.round(this.streamChars / 4);
        const glyph = SPINNER_FRAMES[this.frame % SPINNER_FRAMES.length]!;
        if (!waitingForUser) {
            const label = this.status ?? `${this.verb}…`;
            // Some models send nothing until a whole step is ready (Gemini on Vertex, or thinking that
            // isn't streamed): after a while say what's being waited on, so it doesn't look stuck.
            const quiet = Date.now() - this.lastEventAt;
            const waiting = this.thinkingNow
                ? ` · thinking${quiet >= 10_000 ? ` ${formatDuration(quiet)}` : ""}`
                : quiet >= 10_000 && this.agentWork && this.model && !this.status && !this.active.size && !this.receiving.size
                  ? ` · waiting for ${shortModel(this.model)} ${formatDuration(quiet)}`
                  : "";
            const cancel = this.keys.label("chat:cancel")?.replace(/^escape$/, "esc");
            const cancelHint = this.idleCompacting ? `send a message${cancel ? ` or ${cancel} to cancel` : ""}`
                : cancel ? `${cancel} ${this.queued.length ? "to take back the queued message" : "to interrupt"}` : "";
            status.push(`${theme.accent(glyph)} ${theme.accent(label)} ${theme.muted(`(${elapsed}${tokens ? ` · ↓ ${formatTokens(tokens)} tokens` : ""}${waiting}${cancelHint ? ` · ${cancelHint}` : ""})`)}`);
        }
        const todos = this.toolState.todos;
        if (this.showTodos && todos.length && todos.some((t) => t.status !== "completed")) status.push(...renderTodos(todos, cols).slice(0, 10));
        for (const q of this.queued) {
            const steering = q.mode === "steer" && this.joins(q);
            const label = steering ? `${theme.accent("↳")} steering: ` : "⏵ queued: ";
            status.push(theme.muted(`  ${label}${truncate(plainText(q.text).replace(/\s+/g, " "), cols - 18)}`));
        }
        if (this.queued.length) status.push(theme.subtle(`    /queue to send now, reorder or remove`));
        return { flow: out, status };
    }

    /** What enter does while a turn runs, and what the other key does (none when it does the same). */
    private followUpPlaceholder(): string {
        const k = this.keys.label("chat:submitOtherWay");
        const send = this.keys.label("chat:submit") ?? "enter";
        if (!this.backendSteers()) return `Queue a message for after this turn (${send}) · ${getProvider(this.model?.provider ?? "")?.name ?? "this model"} can't take one mid-turn`;
        return this.followUp() === "steer" ? `Steer the current turn (${send})${k ? ` · ${k} to queue it for after` : ""}` : `Queue a message for after this turn (${send})${k ? ` · ${k} to steer now` : ""}`;
    }

    private renderInput(cols: number): string[] {
        const color = this.inputMode === "bash" ? theme.bashMode : this.inputMode === "memory" ? theme.memoryMode : this.mode === "plan" ? theme.planMode : theme.subtle;
        const symbol = this.inputMode === "bash" ? "!" : this.inputMode === "memory" ? "#" : ">";
        const rule = color("─".repeat(Math.max(10, cols - 1)));
        const placeholder = this.inputMode === "bash" ? "Run a shell command" : this.inputMode === "memory" ? "Add to memory" : this.idleCompacting ? "Type a message to stop compacting and send it" : this.busy ? this.followUpPlaceholder() : 'Try "explain this codebase" or "fix the failing test"';
        const r = this.editor.render(cols - 2, color(symbol) + " ", "  ", { showCursor: true, placeholder });
        const maxInput = Math.max(3, termRows() - 12);
        let inputLines = r.lines;
        if (inputLines.length > maxInput) {
            const start = Math.max(0, Math.min(r.cursorRow - Math.floor(maxInput / 2), inputLines.length - maxInput));
            inputLines = inputLines.slice(start, start + maxInput);
        }
        const out = [rule, ...inputLines, rule];
        const menu = this.completions();
        if (menu && menu.items.length) {
            const labelW = Math.min(36, Math.max(...menu.items.map((i) => width(i.label))) + 2);
            menu.items.forEach((it, i) => {
                const sel = i === this.menuIndex;
                const label = padEnd(sel ? theme.permission(it.label) : it.label, labelW);
                out.push(truncate(`  ${label}${it.description ? theme.muted(it.description) : ""}`, cols - 1));
            });
            return out;
        }
        if (this.showHelp) {
            out.push(...shortcutHelp(cols, this.keys));
            return out;
        }
        out.push(this.footer(cols));
        return out;
    }

    private footer(cols: number): string {
        let left: string;
        if (this.flash && this.flash.until > Date.now()) left = theme.muted(this.flash.text);
        else if (this.inputMode === "bash") left = theme.bashMode("! for bash mode") + theme.muted(" · backspace to exit");
        else if (this.inputMode === "memory") left = theme.memoryMode("# to memorize") + theme.muted(" · backspace to exit");
        else if (this.mode === "default") left = theme.muted("? for shortcuts");
        else {
            const info = modeStyle[this.mode];
            left = info.color(`${info.symbol} ${info.short} on`) + theme.muted(" (shift+tab to cycle)");
        }
        const parts: string[] = [];
        // Watching in the background: lines from these can wake the agent (/bashes lists and stops them).
        let monitors = 0;
        for (const s of this.toolState.shells.values()) if (s.monitor && s.exitCode === null) monitors++;
        if (monitors) parts.push(theme.success(`◉ ${monitors} monitor${monitors === 1 ? "" : "s"}`));
        if (this.model) parts.push(shortModel(this.model));
        if (this.model?.supportsFastMode && (this.session.fastMode ?? this.settings.fastMode)) parts.push("↯ fast");
        const full = this.agent?.contextTokens ? this.contextFull() : undefined;
        if (full) {
            const pct = Math.round(Math.min(1, this.agent!.contextTokens / full) * 100);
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
                context_tokens: this.agent?.contextTokens ?? 0,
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

/** A reply's rendered lines, as they're printed while streaming. */
function assistantLines(lines: string[]): string[] {
    return lines.flatMap((l, i) => (i === 0 ? ["", `${BULLET} ${l}`] : [`  ${l}`]));
}

function shortModel(m: ModelInfo): string {
    return m.name ?? m.id.replace(/^claude-/, "").replace(/^(anthropic|openai|google|meta-llama|mistralai|x-ai|deepseek|qwen)\//, "");
}

/** A call's display without the secrets in it: a diff's file text, a preview. */
function shownDisplay(d: ToolDisplay): ToolDisplay {
    return {
        ...d,
        ...(d.summary !== undefined ? { summary: redact(d.summary) } : {}),
        ...(d.body !== undefined ? { body: redact(d.body) } : {}),
        ...(d.diff ? { diff: { path: d.diff.path, before: redact(d.diff.before), after: redact(d.diff.after) } } : {}),
    };
}

function displayTitle(title: string, tool?: Tool<any>): string {
    if (!tool) return title;
    // "Edit(src/x.ts)" reads better as "Update(src/x.ts)"
    if (tool.name === "Edit" || tool.name === "MultiEdit") return title.replace(/^(Multi)?Edit\(/, "Update(");
    return title;
}

export function renderTodos(todos: TodoItem[], cols: number): string[] {
    return todos.map((todo, i) => {
        const t = { status: todo.status, text: redact((todo.status === "in_progress" ? todo.activeForm : undefined) ?? todo.content) };
        const prefix = i === 0 ? "  ⎿  " : "     ";
        if (t.status === "completed") return theme.muted(prefix) + theme.success("☒ ") + strike(theme.muted(truncate(t.text, cols - 10)));
        if (t.status === "in_progress") return theme.muted(prefix) + theme.accent("◼ ") + bold(truncate(t.text, cols - 10));
        return theme.muted(prefix) + "☐ " + truncate(t.text, cols - 10);
    });
}

/** A message typed while working: the images behind it, and whether it steers the turn or waits for its end. */
export interface QueuedDraft extends Draft {
    mode: FollowUp;
}

/** How long a startup hook waits for MCP servers to connect, as headless mode does. */
const MCP_START_WAIT_MS = 15_000;
const otherFollowUp = (m: FollowUp): FollowUp => (m === "steer" ? "queue" : "steer");

/** One the running turn can take: not a command (it runs after), and without images (they get a turn of their own). */
function steers(d: Draft): boolean {
    return !isCommand(plainText(d.text)) && !imagesIn(d.text, d.attachments).length;
}

/** A slash command, as submitting reads it (`//` is plain text). */
function isCommand(text: string): boolean {
    return text.startsWith("/") && !text.startsWith("//");
}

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

/**
 * Thinking as it's shown: its markdown styled (Codex's summaries open with a **bold** title), wrapped to fit
 * beside the ✻. Links aren't terminal hyperlinks: thinking is cut to its last lines, which could drop a link's end.
 */
function thinkingLines(text: string, cols: number): string[] {
    // Escape codes in the model's own text (a raw hyperlink, a color) are taken out first, for the same reason.
    return text.split("\n").flatMap((l) => wrapLine(inline(stripAnsi(l), false), cols - 4));
}

/** A muted rule across the width with a label: where the resumed history starts and ends. */
function historyRule(label: string, cols: number): string {
    const head = `── ${truncate(label, Math.max(10, cols - 8))} `;
    return theme.subtle(head + "─".repeat(Math.max(2, cols - 2 - width(head))));
}

/**
 * A Claude Code or Codex turn's text without the note that closes it, "[Codex used: Bash(…), Edit(…)]",
 * and the actions the note lists. The note is the message's last text part (or that part's last
 * paragraph), on one line: a mention of one in the reply itself is just text.
 */
export function splitActionsNote(m: Message): { text: string; actions: string[] } {
    const parts = (m.content as Message["content"][number][]).filter((p): p is TextPart => p.type === "text");
    const last = parts.at(-1)?.text.trimEnd() ?? "";
    const note = /(?:^|\n\n)\[([\w][\w .-]*) used: ([^\n]*)\]$/.exec(last);
    if (!note) return { text: textOf(m).trim(), actions: [] };
    // Each action starts with a tool's name and "(": split on the commas before one.
    const actions = note[2]!.split(/, (?=(?:and \d+ more$|[\w.-]+\())/).map((a) => a.trim()).filter(Boolean);
    const text = [...parts.slice(0, -1).map((p) => p.text), last.slice(0, note.index)].join("").trim();
    return { text, actions };
}
