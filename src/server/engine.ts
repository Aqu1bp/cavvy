// The GUI server's engine: every open session (each a Runtime), the projects
// they live in, and the requests the GUI makes. Several sessions can run at
// once, in different projects; each project gets its own settings, trust
// decision, MCP servers and file index, shared by its sessions.

import { Workspace, folderGone } from "./workspace";
import { CliImports } from "./cli-imports";
import { BrowserLoan } from "./browser-loan";
import { StateSync } from "./state-sync";
import { McpSignIns } from "./mcp-sign-ins";
import { Machines } from "./machines";
import { SessionStanding } from "./session-standing";
import { ProviderKeys } from "./provider-setup";
import { PlanHandoff } from "./plan-handoff";
import { SessionArchive } from "./session-archive";
import { SideChats } from "./side-chats";
import { PeerHub } from "./peer-hub";
import { Lending, GUEST_IDLE_MS } from "./lending";
import { SuggestedTasks } from "./suggested-tasks";
import { PlanUsage, limitTiming } from "./plan-usage";
import { dialogOf } from "./drafting";
import type { Wire } from "../util/wire";
import { Guides } from "../github/guides";
import { OpenFiles, launchEditor } from "./open-files";
import { handlers } from "./rpc/index";
import { readStore, updateStore, storeLists, type StoreLists, snoozeOf, STORE_FLAGS } from "./gui-store";
import { isDir, expandHome, str, within, realPath, text, fields, oneOf } from "./rpc/args";
import { FAR_GRACE_MS, searchServers, withServers } from "./far-search";
import { noteScheduleIndex, readScheduleIndex } from "../agent/schedule-host";
import { signInRecipes } from "../agent/sign-in-recipes";
import { localSignInHost } from "../agent/sign-in-host";
import { registerAccountRoots } from "../providers/accounts";
import { worktreeTop } from "../git/sync";
import { type BackgroundTaskInfo, type GitBranchNameInfo, type OthersIn, type TurnOther } from "./protocol";
import type { NewSession } from "./new-session";
import { endedText } from "../agent/background";
import { FileHistory } from "../agent/checkpoints";
import { Terminals } from "./terminals";
import { findSetupScript } from "./scripts";
import { SetupTickets, setupTrusted } from "./setup";
import { RpcError } from "../util/rpc-error";
export { RpcError };
import { randomUUID } from "crypto";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from "fs";
import { lstat } from "fs/promises";
import { basename, join, resolve, sep } from "path";
import { homedir } from "os";
import { cavvyHome, paths } from "../config/paths";
import { computerUseEnabled, loadScope, loadSettings, updateSettings, worktreeSettings, isEffort, type Settings } from "../config/settings";
import { forgetTrustInside, isTrusted, projectConfigSummary, trustedByUser, trustFolder, trustForSession, trustUntilExit } from "../config/trust";
import { fireHooks } from "../agent/hooks";
import { Session, newSessionId } from "../agent/session";
import { findSessionAnywhere, heldSessionFolders, listAllSessions, sessionLabel } from "../agent/session-list";
import { SessionInUseError } from "../agent/session-lock";
import { type Line } from "../agent/session-lines";
import { forkSessionSoon, readForkSource } from "../agent/fork";
import { isFollowUp } from "../agent/queue-store";
import { loadCustomCommands } from "../agent/custom-commands";
import { loadSkills, type Skill } from "../agent/skills";
import { defaultMode, modeAllowed, PERMISSION_MODES, type PermissionMode } from "../permissions/modes";
import { onServer } from "../config/role";
import { cachedListings, clientFor, defaultModelFrom, listAllModels, resolveModelInfo, smallModelFor, type ProviderListing } from "../providers/models";
import { getProvider, providerLabel } from "../providers/registry";
import { WholeTurnsOnly } from "../backends/one-off";

import { AppUpdates } from "./app-update";
import { stopTiming } from "../backends/cli";
import { baseCli } from "../backends/defs";
import { FileIndex } from "../input/mentions";
import { gitRoot, gitBranch, mainOfWorktree, withoutCommits } from "../util/git";
import { enterSessionWorktree, mainCheckoutOf, managedWorktreeOf, othersPresent, pickBase, planRemoval, removeIfPristine, runRemoval, shortBranch, type Removal } from "../git/worktrees";
import { billingOf, sessionWorktreeName, type RunHost } from "./runs";
import { holderOf } from "../agent/turn-places";
import { madeWorktrees } from "../agent/worktree-owners";
import { defaultDetectEnv, EDITOR_IDS, type DetectEnv } from "./editors";
import { pathSettling } from "../util/env";
import { tildePath } from "../util/files";
import { redact } from "../util/redact";
import { errorProblem, type Problem } from "../util/problems";
import { modelSummary } from "./model-summary";
import { promptTitle, Runtime } from "./runtime";
import { browserToLend } from "../tools/browser-tools";
import { onDesktopHostChange } from "../browser/host";
import { type PeerHost } from "./session-peers";
import { narrowerMode } from "../agent/peers";
import type { WakeMemory } from "../agent/wakes";
import { forkUiLogSoon, readSegments, readUiLogSoon, type UiLog } from "./history";
import { CliSignIns } from "./cli-sign-ins";
import { keepCliLinks, keepSideChatLinks } from "./cli-import";
import { claimForDelete, locateSession, purgeTrash, trashSession, type SessionFlags } from "./session-delete";
import { searchSessions } from "./search";
import { usageSummary } from "./usage";
import { type Asked } from "./usage-machines";
import type {
    SimulatorState,
    CommandInfo,
    CreateWorktreeParams,
    CreateWorktreeResult,
    GuiSettings,
    ThemeReport,
    Method,
    Methods,
    PermissionModeId,
    ProjectInfo,
    RemoveWorktreeResult,
    ProviderModels,
    ServerEvent,
    RunOutcome,
    SessionOp,
    SessionSearchHit,
    SessionSearchResult,
    SessionSummary,
} from "./protocol";
import { keybindingsPath, watchKeybindings } from "../keybindings/file";
import { listThemes, watchThemes } from "../themes/store";
import { type ThemeEntry } from "../themes/format";
import type { ThemeReplaced } from "./protocol";
import { modelRef, textOf, type AttachedPart, type ModelInfo } from "../providers/types";
import { isAgentBackend } from "../backends/types";
import { BRANCH_NAME_SYSTEM, branchName, branchPrompt, DRAFT_FAILED } from "../git/generate";
import { toWire } from "./attachments";
import { sideChatsDir } from "../agent/side-chat";
import { TitleQueue } from "./title-queue";
import { autoSettleDays, AUTO_SETTLE_DAYS, forgetPlay } from "./auto-settle";
import { forget } from "./snooze";
import { WorkingIndex } from "./working";
import { keepAwake } from "../agent/keep-awake";

export interface EngineOptions {
    /** How long without a turn running before memory is handed back (default SHRINK_IDLE_MS; tests). */
    shrinkIdleMs?: number;
    /** How long after a session closes, with no turn running, before memory is handed back (default SHRINK_CLOSED_MS; tests). */
    shrinkClosedMs?: number;
    /** --dangerously-skip-permissions: bypass mode may be chosen. */
    allowBypass?: boolean;
    /** The folder the server was started in. */
    startCwd?: string;
    /** Default model when settings don't name one (legacy MODEL in Cavvy .env). */
    fallbackModel?: string;
    /** Lists every provider's models (tests replace it). */
    listModels?: typeof listAllModels;
    /** How long a session no window shows waits to be closed once it has nothing to do (tests shorten it). */
    unloadAfterMs?: number;
    /** For tests: TASK_VERDICT_MAX_MS. */
    taskVerdictMaxMs?: number;
    /** For tests: GUEST_IDLE_MS. */
    guestIdleMs?: number;
    /** For tests: SIDE_CHAT_UNDO_MS. */
    sideChatUndoMs?: number;
    /** For tests: SIDE_CHAT_KEEP_MS. */
    sideChatKeepMs?: number;
    /** How long a window that went away has to come back to its terminals before they're stopped (tests shorten it). */
    terminalGraceMs?: number;
    /** The server's log (stderr), for details the GUI isn't shown. */
    log?: (message: string) => void;
    /** Something of Cavvy's own went wrong: kept in the problems log (src/util/problems.ts). */
    problem?: (problem: Problem) => void;
    /** Where to look for editors (tests point it at fake launchers). */
    editorEnv?: () => DetectEnv;
    /** Starts an editor (tests record the argv instead). */
    launchEditor?: (argv: string[]) => Promise<void>;
    /** Where builds of Cavvy for servers come from (tests bring their own; otherwise this checkout). */
    serverBuilds?: import("../servers/build").BuildSource;
    /** This Cavvy is reached from other machines (it's a server's): a CLI's sign-in can't open the person's browser. */
    away?: boolean;
    /**
     * Where to keep which sessions have a turn running (server/working.ts): given, sessions that were working when
     * this Cavvy last stopped carry on by themselves once it starts. A server's Cavvy gives it (src/servers/host.ts).
     */
    working?: string;
    /** The clock snoozes wake by (tests). */
    now?: () => number;
    /** Told when a turn starts with none running, and when the last one running ends: a Mac server stays awake between the two (src/servers/wake.ts). */
    onTurns?: (running: boolean) => void;
}

/** Long enough for a window that reloads (or reconnects) to open its sessions again. */
const UNLOAD_AFTER_MS = 30_000;
/** Deleted sessions older than a week are purged at start and this often. */
const PURGE_EVERY_MS = 60 * 60 * 1000;
/** How long without a turn running before the server hands memory back (idleNow). */
const SHRINK_IDLE_MS = 5 * 60_000;
/** How long after a session closes, with no turn running, before the server hands memory back (closedNow). */
const SHRINK_CLOSED_MS = 60_000;

export interface EngineClient {
    /** The project this window inspected on Home, before opening a session. */
    homeProject?: string;
    send(ev: ServerEvent): void;
    /** Sessions this client has open. */
    subs: Set<string>;
    /** The window's key, when its connection presented one: its terminals are the window's, not this connection's. */
    window?: string;
    /** On a server: the computer its connection signed in as. Sync keeps what each one sent apart. */
    signedInAs?: string;
    /** The session on its screen (null: none). Undefined until it says, and then all count. */
    shown?: string | null;
    /** Those on its screen that can be read there (session.shown's `reading`): what they have to see is seen. */
    reading?: ReadonlySet<string>;
    /** The theme its window shows (null: none), as it last said, and when. */
    theme?: { id: string | null; scheme: "light" | "dark"; at: number };
    /** The server its window is on (it asked this Cavvy to connect it there): what that server says, it hears itself. */
    machine?: string;
    /** Sessions of servers this machine lends to that this window shows (offers.session), by `name\0id`: it hears how what's lent them changes. */
    lentShown?: Set<string>;
    /** It shows the other machines' sessions (servers.overview): it's told how they change, and what they have to say. */
    watching?: boolean;
    /** Its window is on another machine, across a network (HelloResult.far). */
    far?: boolean;
}

// ---------------------------------------------------------------------------
// The GUI's own state: recent projects, pinned, settled and archived sessions.

/** Runs remembered; an older run's sessions are listed on their own. */
const MAX_RUNS = 50;

function runOutcome(rt: Runtime): RunOutcome {
    if (rt.status === "running" || rt.status === "waiting") return "working";
    return rt.lastTurnStatus === "done" ? "done" : "stopped";
}

// ---------------------------------------------------------------------------

export class Engine {
    readonly cliHistory = new CliImports(this);
    readonly browsers = new BrowserLoan(this);
    readonly sync = new StateSync(this);
    readonly mcpSignIns = new McpSignIns(this);
    readonly machines = new Machines(this);
    readonly keys = new ProviderKeys(this);
    readonly handoff = new PlanHandoff(this);
    readonly archive = new SessionArchive(this);
    readonly sideChats = new SideChats(this);
    readonly flags = new SessionStanding(this);
    readonly peers = new PeerHub({ isAway: () => this.o.away === true, connectedServers: () => this.machines.serverLinks?.connectedServers() ?? new Map() });
    readonly lending = new Lending(this);
    readonly tasks = new SuggestedTasks(this);
    readonly plans = new PlanUsage(this);
    terminals: Terminals;
    /** Script lookup is asynchronous: a tab can close before its shell exists. */
    openingTerminals = new Map<string, { window: string | EngineClient; cancelled: boolean }>();
    /** Setup runs that a window may start, once, in the worktree it just created (see setup.ts). */
    readonly setups = new SetupTickets();
    /** An agent CLI's sign-in started from a window (the setup screen), with no session behind it. */
    readonly cliSignIns = new CliSignIns<EngineClient>({
        // The user's own only: a project's settings can't add or change a sign-in.
        recipes: () => signInRecipes(loadSettings(homedir(), { trusted: false }).signIns),
        host: () => localSignInHost({ away: Boolean(this.o.away) }),
        far: (client) => Boolean(client.far),
        send: (client, ev) => this.clients.has(client) && client.send({ type: "providers.signIn", ...ev }),
        signedIn: async (provider) => {
            await this.keys.connectCli(provider);
            this.broadcast({ type: "models.changed" });
        },
    });
    /** Session titles, asked of one model together when several come at once (title-queue.ts). */
    readonly titles = new TitleQueue();
    readonly clients = new Set<EngineClient>();
    readonly workspaces = new Map<string, Workspace>();

    /** `cwd`'s settings changed: each open folder that reads its local file (a worktree made for a session shares its main checkout's) again. */
    localSettingsChanged(cwd: string) {
        const file = paths.localSettings(cwd);
        for (const ws of this.workspaces.values()) if (ws.cwd === cwd || paths.localSettings(ws.cwd) === file) ws.reload();
    }

    readonly runtimes = new Map<string, Runtime>();
    /** Forks being made (forkSession): a call on one waits until it's made, and fails as making it did. */
    private forking = new Map<string, Promise<Runtime>>();
    /** Each window's latest search: an older one still reading stops. */
    private searches = new WeakMap<EngineClient, number>();
    /** What a window's latest usage summary asked the servers (usage.summary), until it's answered with. */
    usageAsks = new WeakMap<EngineClient, { days: number; brief: boolean; own: Promise<Awaited<ReturnType<typeof usageSummary>>>; there: Promise<Asked> }>();
    /** What a window's latest search asked the servers (searchSessions), until it's answered with. */
    private farSearches = new WeakMap<EngineClient, { key: string; there: ReturnType<typeof searchServers> }>();
    listings: ProviderListing[] = cachedListings();
    readonly fallbackModel?: string;
    private refreshing?: Promise<ProviderListing[]>;
    /** How many refreshes have started, and which of them `listings` is from. */
    private refreshes = { started: 0, shown: 0 };
    /** The CLIs windows asked to turn on (providers.connectCli), one after another. */
    connecting: Promise<unknown> = Promise.resolve();
    /** Folders whose configuration the user chose not to trust (this run). */
    declined = new Set<string>();
    private unloadTimers = new Map<string, ReturnType<typeof setTimeout>>();
    /** Sessions being unloaded (their SessionEnd hooks running): opened again once that's done. */
    closing = new Map<string, Promise<void>>();
    /** Their folders, meanwhile: hooks may still be running there. */
    closingIn = new Map<string, string[]>();

    /** The folders of this app's other sessions that are working now, or closing: a rewind doesn't put files back under them. */
    workingFolders(rt: Runtime): string[] {
        return [...[...this.runtimes.values()].filter((r) => r !== rt && r.busy).flatMap((r) => r.folders), ...[...this.closingIn.values()].flat()];
    }

    /**
     * Who of this app's other sessions, and their sub-agents, wrote in each of `folders` from `since` to `until` (Date.now()):
     * by their calls that began since then and could write there (Runtime.writesSince), each path counted for the
     * deepest of `all` (every worktree of the repository) holding it, so a nested worktree's file isn't its main
     * checkout's. The asking session's own side chat is its own. Keyed by the folder as given.
     */
    othersIn(self: Runtime, folders: string[], since: number, all: string[] = folders, until = Infinity): Map<string, OthersIn> {
        const out = new Map<string, OthersIn>();
        const at = (folder: string) => out.get(folder) ?? (out.set(folder, { who: [], files: [] }), out.get(folder)!);
        const holder = holderOf([...new Set([...all, ...folders])]);
        const asked = new Set(folders);
        const into = (wrote: { files: string[]; named: string[] }, who: TurnOther) => {
            // A command's writes there can't be told from the turn's: who ran it. An edit's are its file's.
            for (const p of wrote.named) {
                const f = holder(p)?.folder;
                if (f && asked.has(f) && !at(f).who.some((o) => o.sessionId === who.sessionId && o.agentId === who.agentId)) at(f).who.push(who);
            }
            for (const p of wrote.files) {
                const f = holder(p)?.folder;
                if (f && asked.has(f)) at(f).files.push(p);
            }
        };
        for (const rt of this.runtimes.values()) {
            if (rt === self || rt.side?.of === self.id) continue;
            const wrote = rt.writesSince(since, until);
            into(wrote.own, { sessionId: rt.id, label: rt.title || "Untitled session" });
            for (const a of wrote.agents) into(a, { sessionId: rt.id, agentId: a.id, label: a.label });
        }
        return out;
    }

    /** A worktree says `by` made it: the other sessions that thought they had read where their work is again. */
    worktreeClaimed(by: Runtime) {
        for (const rt of this.runtimes.values()) if (rt !== by) rt.ownershipChanged();
    }

    /** Session `id` is a side chat of session `of`, open now. */
    sideChatOf(id: string, of: string): boolean {
        return this.runtimes.get(id)?.side?.of === of;
    }

    /**
     * Session `id` is one of this Cavvy home's: open now, or saved in the folder named `keptIn` (as a worktree's note
     * of who made it says, worktree-owners.ts claim). Not one deleted since, or another Cavvy home's. One file is
     * looked for (as it is now: a session deleted since isn't remembered); no folder is listed.
     */
    async sessionHere(id: string, keptIn: string): Promise<boolean> {
        if (this.runtimes.has(id)) return true;
        if (!/^[A-Za-z0-9_-]+$/.test(id) || !/^[A-Za-z0-9-]{1,120}$/.test(keptIn)) return false;
        return lstat(join(paths.projectsDir(), keptIn, `${id}.jsonl`)).then((st) => st.isFile(), () => false);
    }

    /** Worktrees being removed (real paths): no session opens in them meanwhile. */
    removing = new Set<string>();
    /** File names of folders Home's @ searches before a session opens there (the last few, newest last). */
    homeFiles = new Map<string, FileIndex>();
    /** The files of open folders: in the editor, linked to, found and searched. */
    readonly files = new OpenFiles({
        workspaces: this.workspaces,
        runtime: (id) => this.runtime(id),
        editor: () => this.guiSettings().editor,
        editorEnv: () => (this.o.editorEnv ?? defaultDetectEnv)(),
        launchEditor: (argv) => (this.o.launchEditor ?? launchEditor)(argv),
        isAway: () => this.o.away === true,
    });
    /** The guides written to pull requests. */
    readonly guides = new Guides({ modelFor: (cwd) => this.projectModel(cwd), failed: (msg, e) => this.failed(msg, e) });
    /** Closing everything: no new work is taken on, as it would outlive the server. */
    stopping = false;
    private purgeTimer?: ReturnType<typeof setInterval>;
    private limitTimer?: ReturnType<typeof setInterval>;
    now(): number {
        return this.o.now?.() ?? Date.now();
    }

    /** The commands each agent CLI last said it runs itself, so a new session's first message can be one. */
    cliCommandNames = new Map<string, Set<string>>();

    private readonly unregisterAccountRoots: () => void;
    private stopKeybindings?: () => void;
    private stopThemes?: () => void;
    private stopDesktopHost?: () => void;
    /** Agents waiting to hear how a theme they asked for came out (showTheme), by request. */
    themeReports = new Map<string, (r: ThemeReport) => void>();
    /** The desktop app updating itself from main: only the installed app does. */
    readonly updates = new AppUpdates({ emit: (info) => this.broadcast({ type: "app.update", info }) });

    /** This Cavvy is a server's (others reach it): it's the one that may be lent what it hasn't got (borrow). */
    get away(): boolean {
        return Boolean(this.o.away);
    }

    constructor(readonly o: EngineOptions = {}) {
        this.fallbackModel = o.fallbackModel;
        this.terminals = new Terminals({ graceMs: o.terminalGraceMs });
        this.unregisterAccountRoots = registerAccountRoots(() => this.accountProjects());
        if (!o.away) {
            this.stopDesktopHost = onDesktopHostChange(() => {
                this.machines.serverLinks?.relend();
                for (const rt of this.runtimes.values()) if (rt.guest) this.lending.lentChanged(rt);
            });
        }
    }

    log(msg: string) {
        this.o.log?.(redact(msg));
    }

    /** Something that failed and that nobody is shown: said in the log, and kept as a problem with where `e` was thrown. */
    failed(msg: string, e?: unknown) {
        this.log(msg);
        this.o.problem?.({ message: msg, stack: e instanceof Error ? errorProblem(e).stack : undefined });
    }

    async start() {
        void this.firstListings();
        this.plans.loadLimits();
        void Promise.resolve(pathSettling).then(() => this.plans.checkPlans());
        // Every window applies a save of the keybindings file at once.
        this.stopKeybindings = watchKeybindings((r) => this.broadcast({ type: "keybindings.changed", keybindings: { path: keybindingsPath(), ...r } }));
        // And a save of a theme: one an agent is working on changes on screen as it's written.
        this.stopThemes = watchThemes(() => this.broadcast({ type: "themes.changed", themes: listThemes() }));
        this.updates.start();
        this.reopenScheduled();
        void this.resumeWorking();
        // Side chats left by a server that stopped: discarded with it.
        let left: string[] = [];
        try {
            left = readdirSync(sideChatsDir());
        } catch {
            // none
        }
        for (const s of left) keepSideChatLinks(join(sideChatsDir(), s));
        rmSync(sideChatsDir(), { recursive: true, force: true });
        purgeTrash();
        // Snoozes that ran out while Cavvy was closed wake now.
        this.flags.sweep();
        this.purgeTimer = setInterval(() => purgeTrash(), PURGE_EVERY_MS);
        this.purgeTimer.unref?.();
        // Plans are kept current while a window is there to show them (limitsTick).
        this.limitTimer = setInterval(() => void this.plans.limitsTick(), limitTiming.tickMs);
        this.limitTimer.unref?.();
    }

    /**
     * Sessions with saved schedules are opened when the server starts, so
     * they run without a window on them. One that can't be (open in a
     * terminal, its folder gone, not trusted) waits until it's opened.
     */
    private reopenScheduled() {
        for (const [id, e] of Object.entries(readScheduleIndex())) {
            if (this.runtimes.has(id)) continue;
            try {
                if (!isDir(e.cwd) || !isTrusted(e.cwd)) continue;
                const rt = this.openSession(id);
                // Nothing to run after all (deleted since): let it go again.
                void rt.ready.then(() => this.unloadIfUnused(id), () => undefined);
            } catch (err) {
                const gone = err instanceof RpcError && err.code === "not_found";
                if (gone) noteScheduleIndex(id, e.cwd, false);
                this.failed(`Schedules: couldn't reopen session ${id}: ${(err as Error).message}`, err);
            }
        }
    }

    /** Which sessions have a turn running, when this Cavvy keeps that (EngineOptions.working). */
    private working?: WorkingIndex;

    /** Sessions with a turn running now (turnRunning), for handing memory back once none has for a while. */
    private turnsRunning = new Set<string>();
    private shrinkTimer?: ReturnType<typeof setTimeout>;
    /** The wait under way is closedNow's (a later close starts it again), not a turn's. */
    private shrinkForClosed = false;

    /**
     * No turn has run for SHRINK_IDLE_MS: the runtime hands back what the work left it holding (compiled code not run
     * since, freed pages). Linux, 5 sessions after 55-205 mock turns and closed: 76-80 -> 55-58 MB private, about what
     * it held with them open after a turn each. The next turn compiles again: about 70 ms of CPU more, once.
     */
    private idleNow(id: string) {
        if (this.turnsRunning.delete(id) && !this.turnsRunning.size) this.o.onTurns?.(false);
        if (this.turnsRunning.size || this.stopping || this.shrinkTimer) return;
        this.shrinkLater(this.o.shrinkIdleMs ?? SHRINK_IDLE_MS, false);
    }

    /**
     * A session closed with no turn running: what it held is handed back a minute after the last one closes (a window
     * closing several closes them one after another). Opening and closing sessions, searching or reading usage start
     * no turn, so without this nothing they left was handed back. A turn's wait under way already will.
     */
    private closedNow() {
        if (this.turnsRunning.size || this.stopping || (this.shrinkTimer && !this.shrinkForClosed)) return;
        this.shrinkLater(this.o.shrinkClosedMs ?? SHRINK_CLOSED_MS, true);
    }

    private shrinkLater(ms: number, forClosed: boolean) {
        clearTimeout(this.shrinkTimer);
        this.shrinkForClosed = forClosed;
        this.shrinkTimer = setTimeout(() => {
            this.shrinkTimer = undefined;
            if (!this.turnsRunning.size && !this.stopping) Bun.shrink();
        }, ms);
        this.shrinkTimer.unref?.();
    }

    /** A session's turn started or ended. Once stopping, the list is left as it is: what's cut off now is what carries on next time. */
    turnRunning(rt: Runtime, running: boolean) {
        if (running) {
            if (!this.turnsRunning.size) this.o.onTurns?.(true);
            this.turnsRunning.add(rt.id);
            clearTimeout(this.shrinkTimer);
            this.shrinkTimer = undefined;
        } else {
            this.idleNow(rt.id);
            this.flags.wakeEarly(rt.id, "turn");
        }
        // A side chat isn't carried on after a restart: it's gone with the server.
        if (!this.working || this.stopping || rt.side) return;
        if (running) this.working.started(rt.id, rt.ws.cwd);
        else this.working.ended(rt.id);
    }

    /**
     * The sessions that were working when the Cavvy before this one stopped (an update, a reboot, a crash) carry on:
     * each is opened, which notes its turn as cut off, and given a turn to go on from there. One at a time, so a
     * server with many doesn't start them all in the same moment. A session carried on too often within the hour is
     * left as it is and says so: it may be what keeps bringing Cavvy down.
     */
    private async resumeWorking() {
        if (!this.o.working) return;
        this.working = new WorkingIndex(this.o.working);
        for (const [id, e] of this.working.entries()) {
            if (this.stopping) return;
            try {
                if (!isDir(e.cwd)) {
                    this.working.ended(id);
                    continue;
                }
                const goes = this.working.resume(id);
                // Its turn ended since the list was read (the user got to it first): nothing to carry on.
                if (goes === "gone") continue;
                const rt = this.openSession(id);
                await rt.ready;
                if (goes === "go") rt.resumeAfterRestart();
                else rt.notRestarted();
                // With no window on it, it's closed again once it has nothing running, as one a schedule opened is.
                this.unloadLater(id);
            } catch (err) {
                this.working.ended(id);
                this.failed(`Couldn't carry session ${id} on after the restart: ${(err as Error).message}`, err);
            }
            await new Promise((r) => setTimeout(r, 250));
        }
    }

    async stop() {
        this.stopping = true;
        // First: a call a server's session waits for here is told this machine went away, not answered by its end.
        this.machines.serverLinks?.stopWatching();
        this.mcpSignIns.stop();
        this.peers.stop();
        this.cliSignIns.stop();
        this.plans.planChecks.abort();
        // Plan checks: those waiting don't start; those running are stopped and waited for, alongside the rest of the
        // shutdown, as long as runCli may take to kill one that doesn't stop and give up on its output.
        const limitChecksStopped = Promise.race([Promise.all([...this.plans.limitUnsettled]), new Promise((r) => setTimeout(r, 2 * stopTiming.killMs + 1000))]);
        for (const pending of this.openingTerminals.values()) pending.cancelled = true;
        const terminalsStopped = this.terminals.stop();
        clearInterval(this.purgeTimer);
        clearInterval(this.limitTimer);
        this.flags.alarm.stop();
        clearTimeout(this.shrinkTimer);
        this.stopKeybindings?.();
        this.stopThemes?.();
        this.stopDesktopHost?.();
        this.machines.stopProxies();
        this.updates.stop();
        for (const t of this.unloadTimers.values()) clearTimeout(t);
        this.unloadTimers.clear();
        this.sideChats.stop();
        await Promise.all([...this.runtimes.values()].map((r) => r.close().catch(() => undefined)).concat([...this.closing.values()]));
        this.lending.stop();
        keepAwake.releaseAll(this.runtimes.values());
        await terminalsStopped;
        await Promise.all([...this.browsers.projectBrowsers.values()].map(({ browser }) => browser.dispose()));
        this.browsers.projectBrowsers.clear();
        // What this Cavvy signed in on its servers ends with it.
        await Promise.race([this.machines.serverLinks?.stopAll(), new Promise((r) => setTimeout(r, 3000))]);
        await Promise.race([Promise.all([...this.workspaces.values()].map((w) => w.mcp.closeAll().catch(() => undefined))), new Promise((r) => setTimeout(r, 1500))]);
        await Promise.race([this.plans.checkingPlans, new Promise((r) => setTimeout(r, 1500))]);
        await limitChecksStopped;
        this.unregisterAccountRoots();
    }

    // -----------------------------------------------------------------------
    // Sending

    broadcast(ev: ServerEvent) {
        if (ev.type === "sessions.remove") this.summarySent.delete(ev.id);
        const out = this.numbered(ev);
        for (const c of this.clients) c.send(out);
    }

    /** Config warnings no window was there to show (the server reads its settings before one connects): for the first to say hello. */
    unshown: string[] = [];

    /** A config file that's being ignored. */
    configWarning(message: string) {
        if (this.clients.size) this.broadcast({ type: "toast", level: "error", message });
        else this.unshown.push(message);
    }

    /**
     * The last change sent to the lists a window keeps: its sessions (sessions.upsert, sessions.remove) and the other
     * machines' (servers.overview, servers.session). A list is made with the number it was made at (sessions.lists,
     * servers.overview), and a window that heard changes while it waited for one puts back those after it: they can
     * reach it before the list does, and the list doesn't have them.
     */
    listSeq = 0;

    /** A change to a window's lists, numbered (listSeq); any other event as it is. */
    numbered<E extends ServerEvent>(ev: E): E {
        return ev.type === "sessions.upsert" || ev.type === "sessions.remove" || ev.type === "servers.overview" || ev.type === "servers.session" ? { ...ev, seq: ++this.listSeq } : ev;
    }

    cliCommandsReported(provider: string, cwd: string, names: string[]) {
        this.cliCommandNames.set(`${provider}:${resolve(cwd)}`, new Set(names));
    }

    cliCommands(provider: string | undefined, cwd: string): ReadonlySet<string> | undefined {
        return provider ? this.cliCommandNames.get(`${provider}:${resolve(cwd)}`) : undefined;
    }

    /** The session's simulator changed: the windows that have it open hear of it. */
    sendSimulator(sessionId: string, state: SimulatorState) {
        // One that lends to a session on a server shows in that session: this machine's windows on that server hear of it too.
        const rt = this.runtimes.get(sessionId);
        const lentTo = rt?.guestOf;
        const shown = lentTo !== undefined && rt?.guestSession ? `${lentTo}\0${rt.guestSession.id}` : undefined;
        for (const c of this.clients) if (c.subs.has(sessionId) || (lentTo !== undefined && c.machine === lentTo) || (shown && c.lentShown?.has(shown))) c.send({ type: "simulator.state", sessionId, state });
    }

    /** The folder this machine's sessions for `name`'s are made in, once it's known that it lends that server its browser. */
    async lendingFolder(client: EngineClient, name: string): Promise<string> {
        if (this.o.away) throw new RpcError("This machine lends nothing.", "unsupported");
        if (!(await this.machines.servers(client)).list().some((s) => s.name === name)) throw new RpcError(`No server is called ${name}.`, "invalid");
        if (!browserToLend(loadSettings(homedir(), { trusted: false }))) throw new RpcError("This Mac's browser isn't available to lend right now.", "unavailable");
        const folder = join(cavvyHome(), "guests", name);
        mkdirSync(folder, { recursive: true });
        return folder;
    }

    /**
     * This machine's windows: the ones that show a theme. A window on a server is one too, by its own connection here
     * (gui/src/lib/machines.ts home): it shows this machine's themes, whichever machine its sessions are on.
     */
    private themeWindowClients() {
        return [...this.clients].filter((c) => c.window !== undefined);
    }

    themeWindows(): number {
        return this.themeWindowClients().length;
    }

    /**
     * The theme this machine's windows show (null: none), as the one that changed last says; undefined with no window.
     * A window that hasn't said shows none: one with a theme says so as it starts (gui/src/state/theme-events.ts).
     */
    themeShowing(): { id: string | null; scheme?: "light" | "dark" } | undefined {
        const windows = this.themeWindowClients();
        if (!windows.length) return undefined;
        let last: EngineClient["theme"];
        for (const c of windows) if (c.theme && (!last || c.theme.at >= last.at)) last = c.theme;
        return last ? { id: last.id, scheme: last.scheme } : { id: null };
    }

    /**
     * Shows a theme (null: none) in this machine's windows, and answers how it came out in the first to draw it:
     * undefined when there's no window, `{ sent }` alone when none answered in time.
     */
    async showTheme(id: string | null, entry?: ThemeEntry, replaced?: ThemeReplaced, waitMs = 8000): Promise<{ sent: number; report?: ThemeReport }> {
        const windows = this.themeWindowClients();
        if (!windows.length) return { sent: 0 };
        const request = randomUUID();
        const report = new Promise<ThemeReport | undefined>((done) => {
            const timer = setTimeout(() => {
                this.themeReports.delete(request);
                done(undefined);
            }, waitMs);
            this.themeReports.set(request, (r) => {
                clearTimeout(timer);
                this.themeReports.delete(request);
                done(r);
            });
        });
        for (const c of windows) c.send({ type: "theme.apply", id, ...(entry ? { entry } : {}), ...(replaced ? { replaced } : {}), request });
        return { sent: windows.length, report: await report };
    }

    sessionShown(sessionId: string): boolean {
        // A side chat is shown beside its session (in the side panel): on screen with it.
        const of = this.runtimes.get(sessionId)?.side?.of;
        for (const c of this.clients) if (c.subs.has(sessionId) && (c.shown === undefined || c.shown === sessionId || (of !== undefined && c.shown === of))) return true;
        return false;
    }

    sendOps(sessionId: string, seq: number, ops: SessionOp[]) {
        for (const c of this.clients) if (c.subs.has(sessionId)) c.send({ type: "session.ops", sessionId, seq, ops });
    }

    /** `after`: it goes after what's typed in the composer, not before it. */
    draft(rt: Runtime, text: string, attachments?: AttachedPart[], after = false) {
        const back = toWire(attachments);
        for (const c of this.clients) if (c.subs.has(rt.id)) c.send({ type: "draft", sessionId: rt.id, text, ...back, ...(after ? { after: true as const } : {}) });
    }

    /** The session's name for a notification. */
    notifyTitle(rt: Runtime): string {
        // One line cut at a word (as a title from the prompt is made), not the raw prompt with its
        // newlines. Redacted first: the title reaches every window and the OS notification center.
        const first = rt.firstPrompt();
        return rt.title ?? (first ? promptTitle(redact(first)) : undefined) ?? basename(rt.ws.cwd);
    }

    /**
     * A background task ended on its own (done, failed, stopped by something other than the user's Stop): a
     * toast in a window showing the session, a notification otherwise (the GUI decides, as for turns).
     * Tagged per task, so it's said once however many times it reaches a window.
     */
    notifyBackground(rt: Runtime, task: BackgroundTaskInfo) {
        const outcome = task.status === "done" ? "done" : task.status === "failed" ? "failed" : "stopped";
        this.broadcast({ type: "notify", sessionId: rt.id, kind: "background", title: this.notifyTitle(rt), body: endedText(task), tag: `background:${rt.id}:${task.id}:${task.startedAt}:${outcome}`, task: { id: task.id, outcome } });
    }

    /**
     * What a restart would cost: the sessions it would cut off part way (`working`), and the ones holding a
     * question for the user that it would drop (`waiting`). For a server asked to update (src/servers/host.ts).
     */
    activity(): { sessions: number; working: number; waiting: number } {
        let working = 0;
        let waiting = 0;
        for (const rt of this.runtimes.values()) {
            if (rt.status === "waiting") waiting++;
            else if (!rt.idle) working++;
        }
        return { sessions: this.runtimes.size, working, waiting };
    }

    notify(rt: Runtime, kind: "done" | "permission" | "question" | "plan" | "error", body: string) {
        if (this.tasks.decidingTasks.has(rt.id)) return;
        if (rt.guestOf !== undefined) return this.lending.notifyLent(rt, rt.guestOf, kind, body);
        // A side chat is shown in its parent's panel: its tab says it's waiting, not a notification.
        if (rt.side) return this.sessionChanged(rt);
        // Asking, or stopped by a failure: a snoozed session wakes for it. Finishing wakes only the turn it was
        // snoozed in (turnRunning).
        if (kind !== "done") this.flags.wakeEarly(rt.id, "asks");
        const title = this.notifyTitle(rt);
        this.broadcast({ type: "notify", sessionId: rt.id, kind, title, body });
        // No window is on this computer, only windows on servers: one of those says it, as it would another machine's.
        const windows = [...this.clients].filter((c) => c.watching);
        if (windows.length && windows.every((c) => c.machine)) windows[0]!.send({ type: "servers.notify", sessionId: rt.id, kind, title, body });
        this.sessionChanged(rt);
        const message = `Cavvy: ${body}`;
        void fireHooks(rt.settings(), "Notification", { session_id: rt.id, message, kind, notification_type: kind }, rt.ws.cwd, () => {});
    }

    /** Its work began or stopped, a turn's or what one left running: the computer stays awake for it (src/agent/keep-awake.ts). */
    workChanged(rt: Runtime) {
        keepAwake.set(rt, rt.working);
        this.tasks.sortingChanged(rt);
    }

    /** `listed`: its row is in the windows whatever it holds now (a rewind emptied it). */
    sessionChanged(rt: Runtime, listed = false) {
        this.workChanged(rt);
        if (this.tasks.decidingTasks.has(rt.id)) return;
        // One that lends to a session on a server is never listed: what it asks shows in that session (lentChanged).
        if (rt.guest) return this.lending.lentChanged(rt);
        // A side chat isn't listed: its parent's tab shows how it is.
        // Not one closed a moment ago (closeSideChat), kept for Undo: it's out of the tab.
        if (rt.side) {
            const parent = this.runtimes.get(rt.side.of);
            return parent?.sideChat === rt.id ? parent.sideChatChanged(rt.id, rt.status) : undefined;
        }
        // An empty new session isn't listed. A turn can end with nothing in the history (a !command, a prompt a hook blocked): its row has to hear that it ended.
        // So does one emptied by a rewind (its suggested count goes), and a suggested task's, whose card opens it.
        if (!listed && !rt.session.messageCount && !rt.busy && rt.firstPrompt() === undefined && !this.summarySent.has(rt.id) && !rt.session.meta.suggestedBy) return;
        const member = readStore().runs?.flatMap((r) => r.sessions).find((s) => s.id === rt.id);
        const outcome = runOutcome(rt);
        if (member && !rt.ws.absent && member.outcome !== outcome) updateStore((s) => {
            const saved = s.runs?.flatMap((r) => r.sessions).find((m) => m.id === rt.id);
            if (saved) saved.outcome = outcome;
        });
        // A turn begins in one nothing's kept of yet (made, or last worked before seenAt): what came before is seen as of
        // now, so the turn's end is new to every window alike. On a window's screen with something new to see (its turn
        // ended, it asks): seen.
        if (rt.status === "running") {
            // Past the slack a window allows a row's time (isUnread: 1.5 s), so a quick turn's end is new too.
            if (storeLists(readStore()).seen[rt.id] === undefined) this.flags.recordSeen(rt.id, (rt.sidebarTurnStartedAt ?? this.now()) - 1501);
        } else if (this.flags.seenOn(rt.id)) this.flags.noteSeen(rt, false);
        // Not again as it was last sent (a turn's end told twice: its status, then its notice).
        const session = this.summaryOf(rt);
        const said = JSON.stringify(session);
        if (this.summarySent.get(rt.id) === said) return;
        this.summarySent.set(rt.id, said);
        this.broadcast({ type: "sessions.upsert", session });
    }

    /** Each open session's row as last sent to the windows (sessionChanged): forgotten as it's closed or removed. */
    summarySent = new Map<string, string>();

    workspaceChanged(ws: Workspace) {
        for (const r of this.runtimes.values()) if (r.ws === ws) r.workspaceChanged();
    }

    reloadSettings() {
        for (const ws of this.workspaces.values()) ws.reload();
    }

    // -----------------------------------------------------------------------
    // Plugins

    /** `user`: the user's own settings, when the caller has just read them. */
    bypassAllowed(cwd: string, user?: Settings): boolean {
        // One of the user's servers runs without asking by default (servers/role.ts).
        return Boolean(this.o.allowBypass) || onServer() || Boolean((user ?? loadScope("user", cwd)).permissions?.allowBypass);
    }

    // -----------------------------------------------------------------------
    // Models

    /** Listed at least once since the server started (an empty list is then really empty). */
    listed = false;
    /** Last run's lists, read without asking any provider; whether they were shown before the fresh ones came. */
    private cachedListings?: Promise<boolean>;

    /**
     * Until the providers have answered, what was cached last time (of any
     * age), so the model picker doesn't wait for the slowest of them (a gcloud
     * that doesn't answer held it up for 30s). The fresh lists replace it.
     */
    firstListings(): Promise<unknown> {
        const fresh = this.refreshListings();
        this.cachedListings ??= (this.o.listModels ?? listAllModels)({ cachedOnly: true }).then(
            (l) => {
                if (this.listed || !l.length) return this.listed;
                this.listings = l;
                return true;
            },
            () => false,
        );
        return Promise.race([this.cachedListings, fresh.then(() => true)]).then((shown): unknown => (shown ? undefined : fresh));
    }

    /** `ids`: list these providers again (an instance added or changed), the others from the cache as it stands. */
    refreshListings(force = false, ids?: string[]): Promise<ProviderListing[]> {
        if (this.refreshing && !force && !ids) return this.refreshing;
        const nth = ++this.refreshes.started;
        const p = Promise.resolve(pathSettling).then(() => (this.o.listModels ?? listAllModels)({ refresh: force, ...(ids ? { refreshIds: ids } : {}) }))
            .then((all) => {
                // Read back from the cache as only `ids` were asked, but listed by this server: as fresh as it was.
                const listed = (x: ProviderListing) => x.status === "cached" && !x.error && this.listings.some((y) => y.provider.id === x.provider.id && y.status === "ok" && y.fetchedAt === x.fetchedAt);
                let l = ids ? all.map((x) => (listed(x) ? { ...x, status: "ok" as const } : x)) : all;
                // One started later is in already, and knows what was turned on or off since: those are kept, with this one's lists where they aren't older.
                if (nth < this.refreshes.shown) l = this.listings.map((y) => l.find((x) => x.provider.id === y.provider.id && (x.fetchedAt ?? 0) >= (y.fetchedAt ?? 0)) ?? y);
                else this.refreshes.shown = nth;
                const key = (x: ProviderListing[]) => JSON.stringify(x.map((y) => [y.provider.id, y.provider.name, y.status, y.models.map((m) => [m.id, m.contextWindow, m.pricing])]));
                const changed = key(l) !== key(this.listings);
                this.listings = l;
                this.listed = true;
                if (!changed) return l;
                for (const r of this.runtimes.values()) r.models.refreshModelInfo();
                this.broadcast({ type: "models.changed" });
                return l;
            })
            .catch(() => this.listings)
            .finally(() => {
                if (this.refreshing === p) this.refreshing = undefined;
            });
        this.refreshing = p;
        return p;
    }

    modelsList(): Promise<ProviderModels[]> {
        return Promise.all(this.listings
            .filter((l) => l.status !== "offline")
            .map(async (l) => ({ provider: l.provider.id, providerName: l.provider.name, status: l.status, error: l.error ? redact(l.error) : undefined, billing: await billingOf(l.provider), models: l.models.map(modelSummary) })));
    }

    // -----------------------------------------------------------------------
    // Projects

    /**
     * The mode a session made in `p` starts in when none is asked for: its settings' default (the project's and the
     * local file's count in a folder that's trusted, as workspaceFor opens it), as Runtime takes it.
     */
    private startModeIn(p: string, settings = this.settingsIn(p)): PermissionMode {
        return modeAllowed(defaultMode(settings, p).mode, this.bypassAllowed(p));
    }

    private settingsIn(p: string, found = projectConfigSummary(p)): Settings {
        return this.workspaces.get(p)?.settings ?? loadSettings(p, { trusted: isTrusted(p) || !found.length });
    }

    /** `withMode`: with the mode a session there starts in (Home's folder; not each of the recent ones). */
    inspectProject(path: string, withMode = false): ProjectInfo {
        const p = resolve(expandHome(path));
        const exists = isDir(p);
        const trusted = exists && isTrusted(p);
        const found = exists ? projectConfigSummary(p) : [];
        const main = exists ? mainOfWorktree(p) : undefined;
        // A worktree's repository lists it: git needn't be run to say it's in one.
        const git = exists && Boolean(main ?? gitRoot(p));
        const settings = withMode && exists ? this.settingsIn(p, found) : undefined;
        const fresh = git && settings && worktreeSettings(settings).baseRef === "fresh" ? pickBase(p, "fresh") : undefined;
        const from = fresh?.ref && fresh.label;
        return {
            path: p,
            name: basename(p) || p,
            exists,
            trusted: trusted || (!found.length && exists),
            needsTrust: trusted || this.declined.has(p) ? [] : found,
            // Opened without asking (nothing to protect), but language servers run only where the user said yes.
            askTrust: exists && !found.length && !this.declined.has(p) && !trustedByUser(p),
            branch: git ? gitBranch(p) : undefined,
            git,
            project: main ?? p,
            ...(git && !withoutCommits(p) ? { ownWorktree: true as const } : {}),
            ...(from ? { worktreeFrom: from } : {}),
            ...(settings ? { startMode: this.startModeIn(p, settings) } : {}),
            openedAt: readStore().recent?.find((r) => r.path === p)?.at,
        };
    }

    async trustProject(path: string, trust: boolean): Promise<ProjectInfo> {
        const p = resolve(expandHome(path));
        if (!isDir(p)) throw new RpcError(`${p} isn't a folder`);
        if (trust) {
            this.declined.delete(p);
            try {
                trustFolder(p);
            } catch (e) {
                trustForSession(p);
                this.broadcast({ type: "toast", level: "warn", message: `Trusted for this run only. ${redact((e as Error).message)}` });
            }
            await this.workspaces.get(p)?.trust();
        } else this.declined.add(p);
        for (const rt of [...this.runtimes.values()]) if (rt.ws.absent && rt.ws.cwd === p && isDir(p)) this.folderBack(rt);
        return this.inspectProject(p, true);
    }

    /** What in the folder can run commands; refused (needs_trust) while the user hasn't trusted it or opened it without. */
    checkTrust(p: string): string[] {
        const found = projectConfigSummary(p);
        if (!isTrusted(p) && found.length && !this.declined.has(p)) {
            throw new RpcError(`${p} has configuration (${found.join(", ")}) that can run commands. Trust the folder, or open it without its configuration.`, "needs_trust");
        }
        return found;
    }

    workspaceFor(cwd: string): Workspace {
        const p = resolve(cwd);
        if ([...this.removing].some((dir) => within(dir)(p))) throw new RpcError(`${p} is being removed.`, "busy");
        const existing = this.workspaces.get(p);
        if (existing) return existing;
        // Nor trusted for having nothing in it: what comes back there is asked about then.
        if (!isDir(p)) throw new RpcError(`${tildePath(p)} no longer exists.`, "folder_missing");
        let trusted = isTrusted(p);
        const found = this.checkTrust(p);
        if (!trusted && !found.length) {
            // Nothing to protect yet; rules the user adds later this run come from them.
            trustForSession(p);
            trusted = true;
        }
        const ws = new Workspace(this, p, trusted);
        this.workspaces.set(p, ws);
        return ws;
    }

    /**
     * The worktree at `path` was just created for `client`, which asked for its setup: may the setup script run
     * there? Never throws: the worktree is made either way, and the window says why the script didn't run.
     */
    async grantSetup(client: EngineClient, path: string, preview: CreateWorktreeParams["setupScript"]): Promise<Pick<CreateWorktreeResult, "setup" | "setupError">> {
        try {
            const main = mainCheckoutOf(path);
            if (!setupTrusted(main, path)) return { setupError: "The setup script didn't run: you haven't trusted this repository." };
            const { project, script } = await findSetupScript(path);
            if (!script) return { setupError: "The setup script didn't run: no script is marked to run when a worktree is created (it may have changed in another window)." };
            if (!preview || script.id !== preview.id || script.command !== preview.command) {
                return { setupError: "The setup script didn't run: it no longer matches the script and command previewed when you clicked Create. Review it in the project scripts menu before running it." };
            }
            // Nobody would see it start.
            if (!this.clients.has(client)) return {};
            const ticket = this.setups.issue({ owner: client, path, main, project, script: script.id, command: script.command });
            return { setup: { ticket, script } };
        } catch (e) {
            return { setupError: `The setup script didn't run: ${redact((e as Error).message)}` };
        }
    }

    /**
     * Refused while a session is open inside it: one here (or still closing),
     * or one in another process (a terminal) once it holds its lock, or a
     * `cavvy -w` there that marked itself present before that. From the
     * check until Git is done no session can open there from this server,
     * nor can another removal of it start; its idle workspaces (picked while
     * their paths still resolve) close after.
     */
    async removeWorktree(path: string, worktree: string, deleteIgnored?: string, check?: (plan: Removal) => Promise<void>): Promise<RemoveWorktreeResult> {
        const open = () => [...[...this.runtimes.values()].flatMap((rt) => rt.folders), ...[...this.closingIn.values()].flat(), ...heldSessionFolders()];
        // A terminal's `cavvy -w` is marked present there from its start, before it has a lock.
        const inUse = (dir: string) => othersPresent(dir) || open().some(within(dir));
        const plan = planRemoval({ path, worktree, inUse });
        const reserved = realPath(plan.path);
        if ([...this.removing].some((dir) => within(dir)(reserved) || within(reserved)(dir))) throw new RpcError(`${plan.path} is already being removed.`, "busy");
        this.removing.add(reserved);
        const idle = [...this.workspaces].filter(([cwd]) => within(plan.path)(cwd));
        let result: RemoveWorktreeResult;
        try {
            // Last checks of the caller's own, with the folder reserved: nothing can open there meanwhile.
            await check?.(plan);
            // Asked again just before Git removes it: one in another process may have opened there since.
            result = await runRemoval(plan, { deleteIgnored, inUse }, this.o.log);
        } finally {
            this.removing.delete(reserved);
        }
        if (!result.removed) return result;
        // A new checkout at the same path may hold anything: trust given to this one doesn't carry over.
        try {
            forgetTrustInside(plan.path);
        } catch {
            // not saved: the folder is gone either way
        }
        for (const [cwd, ws] of idle) {
            if (this.workspaces.get(cwd) === ws) this.forgetWorkspace(cwd);
        }
        return result;
    }

    /** Close the workspace of `cwd`, whose folder is gone, unless a session has it. */
    private forgetWorkspace(cwd: string) {
        const ws = this.workspaces.get(cwd);
        if (!ws || [...this.runtimes.values()].some((rt) => rt.ws === ws)) return;
        this.workspaces.delete(cwd);
        ws.files.dispose();
        void ws.mcp.closeAll().catch(() => undefined);
    }

    recentProjects(): ProjectInfo[] {
        const seen = new Map<string, number>();
        for (const r of readStore().recent ?? []) seen.set(r.path, Math.max(seen.get(r.path) ?? 0, r.at));
        for (const [path, at] of this.usedAt) seen.set(path, Math.max(seen.get(path) ?? 0, at));
        // Projects you've used from the terminal show up too.
        // A session in a worktree of its own counts for the project it was started from.
        for (const s of listAllSessions(60)) if (!seen.has(s.from ?? s.cwd)) seen.set(s.from ?? s.cwd, s.updatedAt);
        // The sixteen folders used last, then what they leave out of the sixteen projects used last: many worktrees of one
        // project don't push the others out.
        const out: ProjectInfo[] = [];
        const projects = new Set<string>();
        for (const [path, at] of [...seen].sort((a, b) => b[1] - a[1])) {
            if (projects.size === 16) break;
            const project = mainOfWorktree(path) ?? path;
            const more = out.length >= 16;
            if (more && projects.has(project)) continue;
            const p = this.inspectProject(more ? project : path);
            if (!p.exists) continue;
            projects.add(project);
            out.push({ ...p, openedAt: at });
        }
        return out;
    }

    /** When each project was last used here: the recent list's order, between the store's writes. */
    private usedAt = new Map<string, number>();

    remember(path: string) {
        const now = Date.now();
        this.usedAt.delete(path);
        this.usedAt.set(path, now);
        if (this.usedAt.size > 64) this.usedAt.delete(this.usedAt.keys().next().value!);
        // Written a while ago: nothing to write (it's asked on every message sent, and many sessions in different
        // folders take turns). Saved, the order can be ten minutes behind; while this runs, it isn't.
        const had = readStore().recent?.find((r) => r.path === path);
        if (had && now - had.at < 10 * 60_000 && had.at <= now) return;
        updateStore((s) => {
            s.recent = [{ path, at: Date.now() }, ...(s.recent ?? []).filter((r) => r.path !== path)].slice(0, 30);
        });
    }

    // -----------------------------------------------------------------------
    // Sessions

    summaryOf(rt: Runtime, lists: StoreLists = storeLists(readStore())): SessionSummary {
        const run = lists.runs.get(rt.id);
        return {
            id: rt.id,
            cwd: rt.ws.cwd,
            projectName: basename(rt.session.meta.from ?? rt.ws.cwd) || rt.ws.cwd,
            title: rt.title ?? rt.firstPrompt()?.replace(/\s+/g, " ").slice(0, 120) ?? "New session",
            createdAt: rt.session.meta.createdAt,
            // Its file's time can be a moment later (a turn's end, saved once the turn is put away).
            updatedAt: Math.max(rt.lastActive, rt.session.workedAt ?? -Infinity),
            messages: rt.session.messageCount,
            status: rt.status,
            // Stopped, or cut off and closed when it was opened again (the history says so: runtime.ts).
            ...(rt.status === "idle" && rt.session.messageCount > 0 && rt.lastTurnStatus === "aborted" ? { stopped: true as const } : {}),
            waitingKind: rt.waitingKind,
            turnStartedAt: rt.sidebarTurnStartedAt,
            pinned: lists.pinned.has(rt.id),
            archived: lists.archived.has(rt.id),
            settled: lists.settled.has(rt.id),
            model: rt.session.model,
            live: true,
            ...(rt.session.meta.from ? { from: rt.session.meta.from } : {}),
            ...(rt.suggestedCount ? { suggested: rt.suggestedCount } : {}),
            run: run ? { ...run, ...(rt.ws.absent ? {} : { outcome: runOutcome(rt) }) } : undefined,
            ...snoozeOf(rt.id, lists),
        };
    }

    listSessions(limit = 200, archived = false): SessionSummary[] {
        const lists = storeLists(readStore());
        const { pinned, settled, runs } = lists;
        const arch = lists.archived;
        const out = new Map<string, SessionSummary>();
        // Only the list asked for is read: the other side of `archived` grows with history.
        for (const s of listAllSessions(limit, { match: (s) => arch.has(s.id) === archived && !this.tasks.decidingTasks.has(s.id) })) {
            out.set(s.id, { id: s.id, cwd: s.cwd, projectName: basename(s.from ?? s.cwd) || s.cwd, title: s.title, createdAt: s.createdAt, updatedAt: s.updatedAt, messages: s.messages, status: "idle", ...(s.stopped ? { stopped: true as const } : {}), pinned: pinned.has(s.id), archived: arch.has(s.id), settled: settled.has(s.id), model: s.model, live: false, ...(s.from ? { from: s.from } : {}), run: runs.get(s.id), ...(lists.waiting.get(s.id) ? { suggested: lists.waiting.get(s.id) } : {}), ...snoozeOf(s.id, lists) });
        }
        // A suggested task's session with only its refused prompt (in its composer): listed, though nothing's said in it
        // (the list is cut to `limit` below, as the rest are). One deleted since, or listed as any other now (something
        // was said in it), is forgotten.
        const gone: string[] = [];
        for (const d of readStore().taskDrafts ?? []) {
            if (out.has(d.session)) gone.push(d.session);
            if (out.has(d.session) || this.runtimes.has(d.session) || arch.has(d.session) !== archived) continue;
            const file = findSessionAnywhere(d.session);
            const label = file && sessionLabel(file);
            if (!label || !label.cwd) {
                if (!file) gone.push(d.session);
                continue;
            }
            out.set(d.session, { id: d.session, cwd: label.cwd, projectName: basename(label.from ?? label.cwd) || label.cwd, ...(label.from ? { from: label.from } : {}), title: label.title, createdAt: d.at, updatedAt: d.at, messages: 0, status: "idle", pinned: pinned.has(d.session), archived: arch.has(d.session), settled: settled.has(d.session), live: false });
        }
        if (gone.length) updateStore((s) => {
            s.taskDrafts = (s.taskDrafts ?? []).filter((d) => !gone.includes(d.session));
        });
        for (const rt of this.runtimes.values()) {
            // A suggested task's session is listed while it's loaded, empty too (a refused prompt back in its composer): its card opens it.
            if (rt.guest || rt.side || this.tasks.decidingTasks.has(rt.id) || (!rt.session.messageCount && !rt.busy && !rt.session.meta.suggestedBy) || arch.has(rt.id) !== archived) continue;
            // By when it last worked, which its file can't say yet while it works (Session.worked writes a line a minute).
            out.set(rt.id, this.summaryOf(rt, lists));
        }
        return [...out.values()].filter((s) => s.archived === archived).sort((a, b) => b.updatedAt - a.updatedAt).filter((s, i) => i < limit || s.status === "waiting");
    }

    /** What was said in every session (archived ones marked), read from their files; see search.ts. */
    /** Search's files being read ahead (sessions.searchWarm). */
    searchWarming?: Promise<unknown>;

    async searchSessions(client: EngineClient, query: string, limit = 50, archived?: boolean, rest?: boolean, others?: string, alone = false): Promise<SessionSearchResult> {
        if (query.length > 200) throw new RpcError("The search is longer than 200 characters.");
        const seq = (this.searches.get(client) ?? 0) + 1;
        this.searches.set(client, seq);
        if (query.trim().length < 2) return { hits: [], partial: false };
        const most = Math.max(1, Math.min(Math.floor(limit), 200));
        // On the user's own computer, for its windows: the servers it's connected to are searched at the same time.
        // For a window that's on one of them (`others`, its name): the rest of them, that one searching itself.
        // Asked once for a search: the window asking for the rest of it (`rest`, after an answer the servers' weren't
        // in yet) waits on the same asking. Any other asking is a search of its own.
        const key = JSON.stringify([query, most, archived, others, alone]);
        let far = rest ? this.farSearches.get(client) : undefined;
        const again = far?.key === key;
        if (!far || !again) {
            far = { key, there: !alone && !this.o.away && (!client.machine || others) ? searchServers(new Map([...(this.machines.serverLinks?.connectedServers() ?? [])].filter(([name]) => name !== others)), { query, limit: most, archived }) : Promise.resolve([]) };
            this.farSearches.set(client, far);
        }
        const arch = new Set(readStore().archived ?? []);
        const r = await searchSessions(query, {
            limit: most,
            include: archived === undefined ? undefined : (id) => arch.has(id) === archived,
            stale: () => this.searches.get(client) !== seq || this.stopping,
            open: new Set(this.runtimes.keys()),
        });
        if (r.stale) return { hits: [], partial: true, stale: true };
        // The servers get a moment past this machine's own answer. One slower than that doesn't hold what was found
        // here: that's answered now, said to be waiting for them (pending), and the window asks for the rest.
        // (The rest asked for with nothing kept, on a connection made since: waited for too, not said to be pending again.)
        const there = await (again || rest ? far.there : Promise.race([far.there, new Promise<undefined>((r) => setTimeout(r, FAR_GRACE_MS))]));
        if (this.searches.get(client) !== seq) return { hits: [], partial: true, stale: true };
        if (there && this.farSearches.get(client) === far) this.farSearches.delete(client);
        const here = r.hits.map((h): SessionSearchHit => ({
            id: h.id,
            title: redact(this.runtimes.get(h.id)?.title ?? h.title),
            cwd: h.cwd,
            projectName: basename(h.cwd) || h.cwd,
            archived: arch.has(h.id),
            seg: h.seg,
            index: h.index,
            role: h.role,
            snippet: h.snippet,
            ...(h.match ? { match: h.match } : {}),
            at: h.at,
        }));
        return there ? withServers({ partial: r.partial, hits: here }, there, most) : { partial: r.partial, pending: true, hits: here };
    }

    defaultMode(ws: Workspace): PermissionMode {
        // Bypass as a default only counts from the user's own settings file, or on one of the user's servers.
        return defaultMode(ws.settings, ws.cwd).mode;
    }

    /** A session's running side: its agent, in a workspace. */
    startRuntime(ws: Workspace, session: Session, o: ConstructorParameters<typeof Runtime>[3]): Runtime {
        return new Runtime(this, ws, session, o);
    }

    async createSession(cwd: string, opts: NewSession = {}): Promise<Runtime> {
        const p = resolve(expandHome(cwd));
        if (!isDir(p)) throw new RpcError(`${p} isn't a folder`);
        const ws = this.workspaceFor(p);
        const session = Session.create(p);
        // Kept in its first line, so it lasts through compaction and restarts (StartSession's bound on chains).
        if (opts.startedBy) session.meta.startedBy = opts.startedBy;
        if (opts.from) session.meta.from = opts.from;
        if (opts.startedOn) session.meta.startedOn = opts.startedOn;
        if (opts.onBranch) session.meta.onBranch = true;
        if (opts.suggestedBy) session.meta.suggestedBy = opts.suggestedBy;
        if (opts.sorts) session.meta.sorts = true;
        // Apply inherited selections before Runtime starts model setup; native threads stay fresh.
        for (const [provider, id] of Object.entries(opts.accounts ?? {})) session.setAccount(provider, id);
        const mode = opts.mode && PERMISSION_MODES.includes(opts.mode) ? opts.mode : this.defaultMode(ws);
        const rt = new Runtime(this, ws, session, { mode, resumed: false, guestOf: opts.guestOf });
        this.runtimes.set(rt.id, rt);
        if (!opts.unlisted) this.remember(opts.from ?? p);
        await rt.ready.catch(() => undefined);
        if (opts.model) await rt.models.setModel(opts.model);
        return rt;
    }

    /**
     * A new session in a worktree of its own: on no branch (its agent makes one, OWN_WORKTREE_NOTE), at the folder's
     * commit (or `from`, the branch the user picked; or origin/HEAD, as the `worktree.baseRef` setting says; always the
     * folder's for one another session's agent started, `startedBy`: StartSession says so), named from `about` (its first message), where
     * `cavvy --worktree` puts one.
     * Outside a Git repository, or in one with no commits yet, in the folder itself. The folder's trust is asked first; a
     * session that then can't start leaves no worktree behind.
     */
    async createInOwnWorktree(cwd: string, about: string, opts: { model?: string; mode?: PermissionModeId; accounts?: Record<string, string>; startedBy?: string }, start?: string): Promise<Runtime> {
        const from = resolve(expandHome(cwd));
        if (!isDir(from)) throw new RpcError(`${from} isn't a folder`);
        this.checkTrust(from);
        // Nothing to check out: told from its files, not by Git failing to make one, which is no yes to work in the folder.
        if (!start && withoutCommits(from)) return await this.createSession(from, opts);
        const settings = this.workspaces.get(from)?.settings ?? loadSettings(from, { trusted: isTrusted(from) });
        const set = worktreeSettings(settings);
        const branchPrefix = set.branchPrefix, baseRef = opts.startedBy ? "head" : set.baseRef;
        let wt;
        try {
            // Not in the folder of one removed as unused: opened again, that one's made again there (putBackWorktree).
            const removed = Object.values(readStore().unusedRemoved ?? {}).map((r) => r.path);
            wt = await enterSessionWorktree({ cwd: from, like: sessionWorktreeName(about), branchPrefix, baseRef, from: start, detached: true, reserved: removed }, this.o.log);
        } catch (e) {
            // Trust is asked as for the folder itself.
            if (e instanceof RpcError && e.code === "needs_trust") throw e;
            // Not in a Git repository (as Git says now: one made there since it was looked at counts): the folder itself.
            // Not when a branch was picked: that isn't what's in the folder.
            if (!start && e instanceof RpcError && e.code === "not_git") return await this.createSession(from, opts);
            // The branch picked is gone: another one is picked.
            if (start && e instanceof RpcError && e.code === "bad_base") throw e;
            // Anything else: the window offers to work in the folder instead.
            throw new RpcError(`Couldn't make a worktree: ${redact((e as Error)?.message ?? String(e))}`, "worktree_failed");
        }
        // The folder as the user left it: opened without its configuration, or trusted (the same files, in a worktree
        // that isn't inside it), for this run, as the terminal carries it.
        if (this.declined.has(from)) this.declined.add(wt.cwd);
        else if (trustedByUser(from) && !isTrusted(wt.cwd) && wt.sameFolder && baseRef === "head" && !start) trustUntilExit(wt.cwd);
        try {
            const rt = await this.createSession(wt.cwd, { ...opts, from, ...(start ? { startedOn: shortBranch(start) } : {}) });
            // Its own, as a worktree one of its calls made is: the header counts its branch.
            const made = (await madeWorktrees(wt.path)).find((w) => w.path === wt.path || realPath(w.path) === realPath(wt.path));
            if (made) rt.addOwnWorktree(made.path, made.at);
            return rt;
        } catch (e) {
            const found = start ? projectConfigSummary(wt.cwd) : [];
            await removeIfPristine({ main: wt.main, path: wt.path, ignoredIsWork: false }, this.o.log).catch(() => undefined);
            // The branch picked has configuration the folder it was asked from doesn't: the repository's trust covers it.
            if (start && e instanceof RpcError && e.code === "needs_trust") throw new RpcError(`${redact(shortBranch(start))} has configuration (${found.join(", ")}) that can run commands.`, "needs_trust", wt.main);
            // Trust in the folder it was asked from didn't reach the new checkout (one outside it, from another commit):
            // trusting that folder again wouldn't help, working in it would.
            if (e instanceof RpcError && e.code === "needs_trust") throw new RpcError(`Couldn't make a worktree: ${e.message}`, "worktree_failed");
            throw e;
        }
    }

    /** Each session's wake memory (wakes.ts WakeMemory), kept while the server runs: closing a session doesn't lift Esc or the hourly limit. */
    private wakeMemories = new Map<string, WakeMemory>();

    wakeMemory(id: string): WakeMemory {
        let m = this.wakeMemories.get(id);
        if (!m) this.wakeMemories.set(id, (m = { started: [], paused: false }));
        return m;
    }

    /** Sessions started by another session's agent, and when each started others (session-peers.ts start's bounds). */
    private sessionStarts = { startedBy: new Map<string, string>(), times: new Map<string, number[]>() };

    /** What a session's agent reaching the others (session-peers.ts) does through the engine. */
    peerHost(): PeerHost {
        return {
            // Side chats aren't sessions other agents reach.
            live: () => [...this.runtimes.values()].filter((rt) => !rt.side),
            get: (id) => (this.runtimes.get(id)?.side ? undefined : this.runtimes.get(id)),
            open: async (id) => {
                if (this.stopping) throw new RpcError("Cavvy server is stopping.", "stopping");
                while (this.closing.has(id)) await this.afterClosing(id);
                const loaded = this.runtimes.has(id);
                const rt = this.openSession(id);
                if (!loaded) await rt.ready.catch(() => undefined);
                return rt;
            },
            create: (cwd, o) => {
                if (this.stopping) throw new RpcError("Cavvy server is stopping.", "stopping");
                const opts = { mode: o.mode, accounts: o.accounts, startedBy: o.startedBy };
                return o.ownWorktree ? this.createInOwnWorktree(cwd, o.ownWorktree.about, opts) : this.createSession(cwd, opts);
            },
            defaultMode: (ws) => this.defaultMode(ws),
            defaultModeIn: (cwd) => {
                const p = resolve(expandHome(cwd));
                if (!isDir(p)) throw new RpcError(`${p} isn't a folder`);
                // Each as a session made here would come out: Manual for what isn't a mode, and for Bypass where it isn't turned on (Runtime).
                const real = (m: PermissionMode): PermissionMode => (PERMISSION_MODES.includes(m) ? modeAllowed(m, this.bypassAllowed(p)) : "default");
                const folder = real(this.defaultMode(this.workspaceFor(p)));
                // On the user's own computer, no freer than their own settings file says: the folder's file can ask
                // for more of the user (Manual, Plan), but isn't their word on what another machine's session gets.
                return onServer() ? folder : narrowerMode(folder, real(defaultMode(loadScope("user", p), p).mode));
            },
            // Its recent folders, and what's inside one (a worktree of the project's): each as the folder it really is,
            // so a link inside one that leads elsewhere isn't inside it. A recent folder counts only while the path it
            // was opened by is still the folder itself: one put in its place since as a link (by a session working in
            // the folder above it, say) would lead wherever that link does.
            known: (cwd) => {
                const real = (path: string) => {
                    try {
                        return realpathSync(path);
                    } catch {
                        return undefined;
                    }
                };
                const p = real(resolve(expandHome(cwd)));
                if (!p || !isDir(p)) return undefined;
                const roots = [...new Set([...this.usedAt.keys(), ...(readStore().recent ?? []).map((r) => r.path)])].filter((r) => real(r) === r);
                return roots.some((r) => p === r || p.startsWith(r.endsWith(sep) ? r : r + sep)) ? p : undefined;
            },
            listings: () => this.listings,
            release: (id) => this.unloadLater(id),
            starts: this.sessionStarts,
        };
    }

    /** What a run (runs.ts) does through the engine. */
    runHost(): RunHost {
        return {
            listings: async () => {
                if (!this.listed) await this.firstListings();
                return this.listings;
            },
            declined: (path) => this.declined.has(resolve(path)),
            decline: (path) => void this.declined.add(resolve(path)),
            bypassAllowed: (cwd) => this.bypassAllowed(cwd),
            stopping: () => this.stopping,
            openSession: (cwd, mode) => this.createSession(cwd, { mode }),
            discard: (id) => this.unloadIfUnused(id),
            release: (id) => this.unloadLater(id),
            record: (run) => {
                const saved = updateStore((s) => {
                    // A preceding model can finish while the next worktree is made.
                    const previous = s.runs?.find((r) => r.id === run.id);
                    const sessions = run.sessions.map((m) => previous?.sessions.find((p) => p.id === m.id) ?? m);
                    s.runs = [{ ...run, sessions }, ...(s.runs ?? []).filter((r) => r.id !== run.id)].slice(0, MAX_RUNS);
                });
                if (!saved) throw new RpcError("Cavvy couldn't save this run.");
            },
            log: this.o.log,
        };
    }

    /**
     * Fork an open session at the end of the turn of its prompt `index`
     * (src/agent/fork.ts), and open the fork with the original's model,
     * speed, mode and effort.
     */
    forkSession(original: Runtime, index: unknown, text: string, turnId: string, id = newSessionId(), createdAt?: number): Promise<Runtime> {
        // Begun after this call's reply is on its way: before it, its first steps held the reply 12 ms (100,000 items).
        const made = new Promise<void>((r) => setImmediate(r)).then(() => this.makeFork(original, index, text, turnId, id, createdAt));
        this.forking.set(id, made);
        made.then(
            () => this.forking.delete(id),
            // What's asked of it a while after says why it isn't there.
            () => setTimeout(() => this.forking.delete(id), 60_000).unref?.(),
        );
        return made;
    }

    private async makeFork(original: Runtime, index: unknown, text: string, turnId: string, id: string, createdAt?: number): Promise<Runtime> {
        // Only to find a turn the window hasn't been sent: all of a 100,000-item Claude Code session's took 3 s.
        if (!original.rewinds.hasTurn(turnId)) await original.transcript.allTurns();
        // Its records and its log, a slice at a time, before anything's made (what's written meanwhile is read with the rest).
        let log: UiLog | undefined;
        let source: Line[];
        try {
            [log, source] = await Promise.all([readUiLogSoon(original.session.path, original.id), readForkSource(original.session.path)]);
        } catch (e) {
            throw new RpcError(`Couldn't fork the session: ${redact((e as Error).message)}`);
        }
        const cut = original.rewinds.forkPoint(index, text, turnId);
        // As they are now: the original may go on while the fork's model is set up.
        const notes = original.rewinds.notesAt(cut);
        const effort = original.effort;
        let session: Session;
        let keep: () => void;
        try {
            ({ session, keep } = await forkSessionSoon(original.session, { cut, model: original.model && modelRef(original.model), title: original.title ?? original.firstPrompt(), shareBackends: !original.busy, source, id, createdAt }));
        } catch (e) {
            throw new RpcError(`Couldn't fork the session: ${redact((e as Error).message)}`);
        }
        // The lines it was just loaded from, for its runtime (Session.takeLoadedLines): not read from the file again.
        keep();
        if (log) {
            const segments = readSegments(session.path, { takeLoadedLines: () => session.peekLoadedLines() });
            // Not opened elsewhere meanwhile (its file is in the folder's list now: openSession waits): opened here, once it has its log.
            await forkUiLogSoon({ file: session.path, id: session.meta.id }, log, segments);
            keep();
        }
        // Made now, by the person: it goes to the top of the sidebar, and stays there until something else works.
        session.worked(Date.now(), true);
        // The original's folder, already trusted to open it; bypass mode still needs allowing (the constructor checks).
        let rt: Runtime;
        try {
            rt = new Runtime(this, original.ws, session, { mode: original.mode, resumed: true });
        } catch (e) {
            session.release();
            throw e;
        }
        this.runtimes.set(rt.id, rt);
        await rt.ready.catch(() => undefined);
        if (effort) rt.setEffort(effort);
        rt.rewinds.forkedFrom(notes);
        this.sessionChanged(rt);
        return rt;
    }

    loadSession(id: string): Session {
        const file = findSessionAnywhere(id);
        if (!file) throw new RpcError(`No session ${id}`, "not_found");
        try {
            return Session.load(file);
        } catch (e) {
            if (e instanceof SessionInUseError) throw new RpcError(e.message, "in_use");
            throw new RpcError(`Could not open the session: ${redact((e as Error).message)}`);
        }
    }

    /** `toRead`: also with its folder gone (its worktree removed, say), when nothing of it can run (Workspace.absent). */
    openSession(id: string, toRead = false): Runtime {
        const live = this.runtimes.get(id);
        if (live) return toRead ? live : this.runtime(id);
        if (this.forking.has(id)) throw new RpcError("This fork is still being made. Try again in a moment.", "in_use");
        const session = this.loadSession(id);
        let rt: Runtime;
        try {
            const gone = isDir(session.meta.cwd) ? undefined : folderGone(session.meta.cwd);
            if (gone && !toRead) throw gone;
            // Set up again once it's back, not as it was, nor as it reads while it's gone.
            if (gone) this.forgetWorkspace(resolve(session.meta.cwd));
            const ws = gone ? new Workspace(this, resolve(session.meta.cwd), false, true) : this.workspaceFor(session.meta.cwd);
            rt = new Runtime(this, ws, session, { mode: this.defaultMode(ws), resumed: true });
            if (gone) rt.notice(gone.message, "warn");
        } catch (e) {
            // A folder still to be trusted, say: the terminal may open it meanwhile.
            session.release();
            throw e;
        }
        this.runtimes.set(rt.id, rt);
        // A start of one of its suggestions left halfway: started, if a session here took it, or waiting again.
        rt.suggestions.settleStarting((key) => (this.tasks.startingTasks.has(key) ? "running" : this.tasks.taskStartedFor(key)));
        // What it suggested, as it is now: for the other sessions in its repository, and for its row while it isn't open.
        this.tasks.suggestionsKept(rt);
        // Deleted a moment ago and put back: its side chat comes back with it.
        const kept = this.sideChats.closedSideChats.get(id);
        if (kept?.deleted && this.runtimes.get(kept.rt.id) === kept.rt) {
            clearTimeout(kept.timer);
            this.sideChats.closedSideChats.delete(id);
            rt.sideChatChanged(kept.rt.id, kept.rt.status);
        }
        return rt;
    }

    /**
     * `rt` was opened to be read, and its folder is back: closed, and its windows open it again as any other. Nothing
     * they asked for is done in it before they show it: its mode and model can be others, from the folder's settings.
     */
    folderBack(rt: Runtime) {
        const windows = [...this.clients].filter((c) => c.subs.delete(rt.id));
        void this.unload(rt).finally(() => {
            for (const c of windows) c.send({ type: "session.reload", sessionId: rt.id });
        });
    }

    /** Why `rt`, opened to be read, does nothing else. Its folder back, the trust it may need is asked for first. */
    private onlyRead(rt: Runtime): RpcError {
        if (!isDir(rt.ws.cwd)) return folderGone(rt.ws.cwd);
        try {
            this.checkTrust(rt.ws.cwd);
        } catch (e) {
            // Sending offers only to trust it; opening the session again, to go without its configuration too.
            return new RpcError((e as Error).message.replace(/ Trust the folder, or .*$/, ""), "needs_trust", rt.ws.cwd);
        }
        this.folderBack(rt);
        return new RpcError("This session's folder is back. Try again.", "busy");
    }

    /**
     * A session no window shows is closed once it has nothing running or
     * waiting, as quitting a terminal would, so a terminal can resume it.
     * One still working is checked again later.
     */
    unloadIfUnused(id: string) {
        const rt = this.runtimes.get(id);
        if (!rt || this.stopping || [...this.clients].some((c) => c.subs.has(id))) return;
        // A side chat stays as long as its parent is open (its panel shows it again), and goes with it; or while it's
        // kept for an Undo (closeSideChat, deleteSession).
        if (rt.side && (this.runtimes.has(rt.side.of) || this.sideChats.closedSideChats.get(rt.side.of)?.rt === rt)) return;
        if (rt.side) return void this.sideChats.discardSideChat(rt);
        // One a server's session is lent tools through stays until it has sat unused for a while (guestLater), and
        // while a window shows its simulator or browser.
        if (rt.guest && (rt.simulator.watched || rt.browser.watching())) return this.lending.guestLater(rt);
        if (rt.guest && Date.now() - rt.lastLent < (this.o.guestIdleMs ?? GUEST_IDLE_MS)) return;
        // A watch (a pull request) goes on with no window open: it wakes the session when there's news.
        if (!rt.idle || rt.scheduled || rt.watching) return this.unloadLater(id);
        void this.unload(rt);
    }

    /** Close a session as quitting a terminal would (its SessionEnd hooks run); it can be opened again once that's done. */
    unload(rt: Runtime): Promise<void> {
        const id = rt.id;
        if (rt.guest) this.lending.guestGone(rt);
        // Its side chat goes with it, and one closed a moment ago: closed once they are too (a worktree's removal waits
        // for that: their agent CLIs work in its folder).
        const side = rt.sideChat ? this.runtimes.get(rt.sideChat) : undefined;
        const sides = [side ? this.sideChats.discardSideChat(side) : undefined, this.sideChats.dropClosedSideChat(id)].map((p) => p?.catch(() => undefined));
        const timer = this.unloadTimers.get(id);
        if (timer) clearTimeout(timer);
        this.unloadTimers.delete(id);
        this.keptSince.delete(id);
        this.runtimes.delete(id);
        keepAwake.set(rt, false);
        this.summarySent.delete(id);
        if (this.turnsRunning.has(id)) this.idleNow(id);
        // Nothing of it was ever saved (only a ! command ran in it, say): there's no file to open it from again,
        // so the windows that list it are told it's gone, not left with a row that opens nothing. None was told of
        // one a suggested start discards.
        if (!existsSync(rt.session.path) && !this.tasks.decidingTasks.has(id)) this.broadcast({ type: "sessions.remove", id });
        // What follows the close doesn't name `rt`: a function that ran stays within the collector's reach for a
        // while after (a word on the stack it takes for a pointer), and one that held the session kept all of it.
        const file = rt.session.path, cwd = rt.ws.cwd;
        const own = rt.session.meta.from && !rt.session.meta.onBranch && rt.session.made.some((m) => within(m.path)(cwd)) && !rt.session.messages.length;
        const done: Promise<void> = Promise.all([rt.close().catch(() => undefined), ...sides])
            .then(async () => {
                if (!own) return;
                // Closed: its folders no longer hold the worktree (removeWorktree's check), while opening it again
                // still waits for this.
                if (this.closing.get(id) === done) this.closingIn.delete(id);
                await this.removeOrphan(id, file, cwd).catch(() => undefined);
            })
            .finally(() => {
                this.closedNow();
                if (this.closing.get(id) === done) {
                    this.closing.delete(id);
                    this.closingIn.delete(id);
                }
                // Its files' history isn't kept for as long as the server runs, unless it's opened again meanwhile
                // (the same history then) or its turn is still stopping (still saving to it).
                if (!rt.closedMidTurn) void FileHistory.release(rt.session, () => !this.stopping && !this.runtimes.has(id) && !this.closing.has(id)).catch(() => undefined);
            });
        this.closing.set(id, done);
        this.closingIn.set(id, rt.folders);
        if (rt.ws.absent) {
            rt.ws.files.dispose();
            void rt.ws.mcp.closeAll().catch(() => undefined);
        }
        return done;
    }

    /**
     * Made in a worktree of its own and never saved (its window went away as it was made): nothing lists it or can
     * open it again, so once it's closed its worktree goes, as an unused one does when archived (unusedWorktree).
     */
    private async removeOrphan(id: string, file: string, cwd: string): Promise<void> {
        const found = managedWorktreeOf(cwd);
        const unused = async () => !existsSync(file) && found !== undefined && (await this.archive.unusedWorktree(id, cwd, found)) !== undefined;
        if (!found || !(await unused())) return;
        await this.removeWorktree(cwd, found.worktree.path, undefined, async () => {
            if (!(await unused())) throw new RpcError("Something changed in this session's worktree, so it stays.", "not_unused");
        });
    }

    private unloadLater(id: string) {
        if (this.stopping || this.unloadTimers.has(id)) return;
        const t = setTimeout(() => {
            this.unloadTimers.delete(id);
            if (this.sideChats.keptForSideChat(id)) return this.unloadLater(id);
            this.unloadIfUnused(id);
        }, this.o.unloadAfterMs ?? UNLOAD_AFTER_MS);
        t.unref?.();
        this.unloadTimers.set(id, t);
    }

    /** Sessions whose window went away (dropClient), and since when none has shown them or their side chat worked. */
    keptSince = new Map<string, number>();

    /** A window went away (closed, reloading, or lost its connection). Its terminals wait a while for it to come back. */
    dropClient(client: EngineClient) {
        this.clients.delete(client);
        this.files.stopSearch(client);
        this.mcpSignIns.drop(client);
        this.lending.drop(client);
        if (this.machines.codeShownBy === client) this.machines.phones?.hideCode();
        this.peers.leave(client);
        for (const [name, asker] of this.machines.serverAskers) if (asker === client) this.machines.serverAskers.delete(name);
        this.terminals.drop(client);
        const project = this.browsers.projectBrowsers.get(client);
        if (project) {
            this.browsers.projectBrowsers.delete(client);
            void project.browser.dispose();
        }
        for (const { browser } of this.browsers.projectBrowsers.values()) browser.unwatch(client);
        for (const rt of this.runtimes.values()) rt.browser.unwatch(client);
        for (const rt of this.runtimes.values()) rt.simulator.unwatch(client);
        this.setups.drop(client);
        this.cliSignIns.drop(client);
        for (const rt of this.runtimes.values()) {
            rt.setDrafting(client, false);
            rt.setDrafting(dialogOf(client), false);
        }
        for (const id of client.subs) {
            this.keptSince.set(id, Date.now());
            this.unloadLater(id);
        }
    }

    /** The window shows the session from now on. If it went away while the session was being set up, it's closed later. */
    watch(client: EngineClient, id: string) {
        client.subs.add(id);
        // Back on screen: a later wait for it starts afresh.
        this.keptSince.delete(id);
        if (!this.clients.has(client)) this.unloadLater(id);
    }

    /**
     * Before opening a session that's being unloaded or deleted: once that's
     * done, if the server isn't stopping meanwhile. Callers loop on `closing`
     * (`while (this.closing.has(id)) await ...`) so they act in the same turn
     * they found nothing closing: returning from here leaves a gap in which a
     * delete can start.
     */
    async afterClosing(id: string) {
        await this.closing.get(id);
        if (this.stopping) throw new RpcError("Cavvy server is stopping.", "stopping");
    }

    /**
     * Delete a session: its files go to the trash (session-delete.ts). One
     * that's working is left alone; one open here but idle is closed first.
     * Meanwhile opening or renaming it waits, as for one being unloaded, and
     * then finds nothing. Whether it went to the trash, for Undo: one never saved
     * (nothing but `!` commands run, say) is only closed.
     */
    async deleteSession(id: string): Promise<boolean> {
        // A model still being set up (as it opens) isn't work to refuse over: wait for it, a while.
        const until = Date.now() + 10_000;
        for (;;) {
            while (this.closing.has(id)) await this.afterClosing(id);
            const setup = this.runtimes.get(id)?.models.modelSetup;
            if (!setup || Date.now() >= until) break;
            await Promise.race([setup.catch(() => undefined), new Promise((r) => setTimeout(r, until - Date.now()).unref?.())]);
        }
        const rt = this.runtimes.get(id);
        // Only when one runs: otherwise the delete goes on in the same tick, as before.
        if (rt?.compactingWhileIdle) await rt.yieldIdleCompaction();
        if (rt && !rt.idle) throw new RpcError("This session is still working (a response, queued messages, a question, or shells or tasks running). Stop it first, then delete it.", "busy");
        const store = readStore();
        const snoozedUntil = store.snoozed?.[id]?.until;
        const flags: SessionFlags = { pinned: !!store.pinned?.includes(id), archived: !!store.archived?.includes(id), settled: !!store.settled?.includes(id), neverSettle: !!store.neverSettle?.includes(id), ...(snoozedUntil !== undefined ? { snoozedUntil } : {}) };
        // Held from before its runtime closes until it's in the trash, so a terminal can't take it in between.
        const unsaved = !!rt && !findSessionAnywhere(id);
        const release = unsaved ? () => {} : claimForDelete(locateSession(id).file);
        let trashed = false;
        const work = (async () => {
            try {
                if (rt) {
                    // Its side chat is kept a while, as a closed one is: an Undo puts it back with the session. One
                    // closed before goes.
                    this.sideChats.dropClosedSideChat(id);
                    this.sideChats.closeSideChat(rt, true);
                    this.runtimes.delete(id);
                    keepAwake.set(rt, false);
                    this.summarySent.delete(id);
                    if (this.turnsRunning.has(id)) this.idleNow(id);
                    clearTimeout(this.unloadTimers.get(id));
                    this.unloadTimers.delete(id);
                    this.keptSince.delete(id);
                    // One a server's session is lent tools through: the session there gets a new one for its next call.
                    if (rt.guest) this.lending.guestGone(rt);
                    await rt.close().catch(() => undefined);
                    this.closedNow();
                }
                const file = unsaved ? findSessionAnywhere(id) : locateSession(id).file;
                if (!file) return;
                // Cavvy's own: its CLI sessions stay out of the list to continue once it's gone.
                keepCliLinks([file]);
                trashSession(id, flags);
                trashed = true;
                // What it suggested doesn't count as suggested for the other sessions in its repository while it's in
                // the trash: kept, for when it's put back (session.restore).
                if (readStore().suggested?.some((k) => k.session === id)) updateStore((s) => {
                    s.suggested = (s.suggested ?? []).map((k) => (k.session === id ? { ...k, trashed: true as const } : k));
                });
            } finally {
                release();
            }
        })();
        const done: Promise<void> = work
            .catch(() => undefined)
            .finally(() => {
                if (this.closing.get(id) === done) {
                    this.closing.delete(id);
                    this.closingIn.delete(id);
                }
            });
        this.closing.set(id, done);
        // As for one being unloaded: its SessionEnd hooks may run in its folder meanwhile.
        if (rt) this.closingIn.set(id, rt.folders);
        try {
            await work;
        } catch (e) {
            if (rt) {
                // Closed, but not deleted: windows that had it open it again, as it now is on disk.
                for (const c of this.clients) if (c.subs.delete(id)) c.send({ type: "session.reload", sessionId: id });
                const summary = this.listSessions(1000, flags.archived).find((s) => s.id === id);
                if (summary) this.broadcast({ type: "sessions.upsert", session: summary });
            }
            throw e;
        }
        for (const c of this.clients) c.subs.delete(id);
        updateStore((s) => {
            for (const key of STORE_FLAGS) if (s[key]) s[key] = s[key]!.filter((x) => x !== id);
            forget(s, id);
            forgetPlay(s, id);
            // Its read state stays while Undo can bring it back (MAX_SEEN bounds it); one never saved can't come back.
            if (!trashed && s.seen?.[id] !== undefined) delete s.seen[id];
        });
        this.broadcast({ type: "sessions.remove", id });
        return trashed;
    }

    /** `toRead`: for what only shows it, which a session whose folder is gone can still do. */
    runtime(id: unknown, toRead = false): Runtime {
        if (typeof id !== "string") throw new RpcError("Missing session id");
        const rt = this.runtimes.get(id);
        if (!rt) throw new RpcError("That session isn't open", "not_open");
        if (rt.ws.absent && !toRead) throw this.onlyRead(rt);
        return rt;
    }

    // -----------------------------------------------------------------------
    // Snoozing (snooze.ts)

    /** A new title from the conversation so far. One that isn't open is opened for it, and closed again after. */
    async regenerateTitle(id: string): Promise<string> {
        while (this.closing.has(id)) await this.afterClosing(id);
        const opened = !this.runtimes.has(id);
        const rt = this.openSession(id);
        try {
            return await rt.titles.regenerate();
        } finally {
            if (opened) this.unloadLater(id);
        }
    }

    // -----------------------------------------------------------------------
    // Suggested tasks: a session started from another's suggestion, on this machine, as the user

    // A folder's branch: fetch, pull, switch, create (src/git/sync.ts)

    /**
     * `cwd`'s branch may have moved (a commit to a new branch, a switch here or outside, noticed by a read): every
     * session open in it, or in a folder it's in or holds, shows the branch it's on now. A HEAD file read each, no git.
     */
    branchMoved(cwd: string) {
        const near = within(cwd);
        for (const rt of this.runtimes.values()) if (rt.folders.some((f) => near(f) || within(f)(cwd))) rt.git.branchMoved();
    }

    /** Folders with a fetch, pull or switch under way (their work tree's top). */
    private gitBusy = new Set<string>();

    gitFolder(v: unknown): string {
        const cwd = resolve(expandHome(text(v, "cwd", 4096)));
        if (!isDir(cwd)) throw new RpcError(`${cwd} isn't a folder.`, "not_found");
        return cwd;
    }

    /**
     * One at a time per work tree, in a folder the user trusts (git runs the repository's configured programs).
     * `changes`: it moves HEAD or the files, so it's refused while a session there works, and holds those sessions
     * (no turn starts) until it's done.
     */
    async gitAction<T>(v: unknown, changes: boolean, work: (cwd: string) => Promise<T>): Promise<T> {
        const cwd = this.gitFolder(v);
        if (!isTrusted(cwd)) throw new RpcError("Trust this folder first: Git runs the repository's configured programs.", "needs_trust", cwd);
        const top = await worktreeTop(cwd);
        if (this.gitBusy.has(top)) throw new RpcError("Another Git action is running in this folder.", "busy");
        // Worktrees Cavvy keeps inside this one are folders of their own.
        const nested = within(join(top, ".claude", "worktrees"));
        const here = [...this.runtimes.values()].filter((rt) => rt.folders.some((f) => within(top)(f) && !nested(f)));
        this.gitBusy.add(top);
        try {
            if (changes) {
                for (const rt of here) if (await rt.git.working()) throw new RpcError("A session is working in this folder. Wait for it to finish, or stop it.", "busy");
                const done = work(cwd);
                await Promise.all(here.map((rt) => rt.git.hold(done).catch(() => undefined)));
                return await done;
            }
            return await work(cwd);
        } finally {
            this.gitBusy.delete(top);
        }
    }

    // -----------------------------------------------------------------------
    // Providers

    accountProjects(): string[] {
        return [
            ...this.workspaces.keys(), ...this.terminals.projectRoots(),
            ...[...this.runtimes.values()].flatMap((rt) => rt.toolState?.cwd ?? []),
            ...(this.o.startCwd ? [this.o.startCwd] : []),
        ];
    }

    // -----------------------------------------------------------------------
    // Settings

    guiSettings(cwd?: string): GuiSettings {
        const s = loadScope("user", cwd ?? homedir());
        const auto = defaultModelFrom(this.listings);
        const mode = s.permissions?.defaultMode ?? (onServer() ? "bypassPermissions" : undefined);
        // As sessions are held to it (bypassAllowed): the settings' switch, the flag the server was started with, or a server.
        const bypassOn = this.bypassAllowed(cwd ?? homedir(), s);
        return {
            model: s.model,
            ...(auto ? { autoModel: modelRef(auto) } : {}),
            smallModel: s.smallModel,
            reviewModel: s.reviewModel,
            effort: s.effort,
            fastMode: s.fastMode,
            // On one of the user's servers: Bypass unless its settings say otherwise, and always there to choose.
            // As a new session starts in it: a Bypass that isn't turned on here is Manual (Runtime), so the composer
            // doesn't name a mode the session won't run in.
            defaultMode: mode && modeAllowed(mode, bypassOn),
            showThinking: s.showThinking,
            autoCompact: s.autoCompact,
            idleCompaction: s.idleCompaction,
            suggestTasks: s.suggestTasks,
            webSearch: s.webSearch,
            browser: s.browser?.enabled,
            simulator: s.simulator?.enabled,
            computerUse: computerUseEnabled(s) || undefined,
            allowBypass: bypassOn || undefined,
            // Not the switch's doing (a server, or the flag): there it has nothing to do.
            bypassAlways: onServer() || Boolean(this.o.allowBypass) || undefined,
            followUpBehavior: s.followUpBehavior,
            editor: s.editor,
            autoSettleDays: autoSettleDays(s.autoSettleDays),
            keepAwake: s.keepAwake !== false,
            ...(keepAwake.available() ? {} : { keepAwakeUnavailable: true }),
        };
    }

    updateGuiSettings(patch: Wire<GuiSettings>): GuiSettings {
        const cwd = this.o.startCwd ?? homedir();
        /** Emptied, it's unset. */
        const ref = (k: "model" | "smallModel" | "reviewModel" | "editor") => (patch[k] ? str(patch[k], k) : undefined);
        updateSettings("user", cwd, (s) => {
            if ("model" in patch) s.model = ref("model");
            if ("smallModel" in patch) s.smallModel = ref("smallModel");
            if ("reviewModel" in patch) s.reviewModel = ref("reviewModel");
            if ("effort" in patch) s.effort = isEffort(patch.effort) ? patch.effort : undefined;
            if ("fastMode" in patch) {
                if (typeof patch.fastMode !== "boolean") throw new RpcError("fastMode must be a boolean");
                if (patch.fastMode && !resolveModelInfo(ref("model") ?? s.model ?? "")?.supportsFastMode) throw new RpcError("Fast mode is not available for this model/backend");
                s.fastMode = patch.fastMode;
            }
            if ("showThinking" in patch) s.showThinking = Boolean(patch.showThinking);
            if ("autoCompact" in patch) s.autoCompact = patch.autoCompact !== false;
            if ("suggestTasks" in patch) s.suggestTasks = patch.suggestTasks === false ? false : undefined;
            if ("idleCompaction" in patch) s.idleCompaction = patch.idleCompaction === "always" ? "always" : patch.idleCompaction === false ? false : undefined;
            if ("webSearch" in patch && oneOf(patch.webSearch, ["auto", "anthropic", "brave", "tavily", "duckduckgo", "off"])) s.webSearch = patch.webSearch;
            if ("browser" in patch) {
                const { enabled: _, ...rest } = s.browser ?? {};
                s.browser = patch.browser === false ? { ...rest, enabled: false } : Object.keys(rest).length ? rest : undefined;
            }
            if ("computerUse" in patch) s.computerUse = patch.computerUse === true ? { enabled: true } : undefined;
            if ("simulator" in patch) s.simulator = patch.simulator === false ? { enabled: false } : undefined;
            if ("defaultMode" in patch || "allowBypass" in patch) {
                const perms = (s.permissions ??= {});
                if ("defaultMode" in patch) perms.defaultMode = oneOf(patch.defaultMode, PERMISSION_MODES) ? patch.defaultMode : undefined;
                if ("allowBypass" in patch) perms.allowBypass = Boolean(patch.allowBypass) || undefined;
            }
            if ("followUpBehavior" in patch) {
                const v: unknown = patch.followUpBehavior;
                // null or "" clears it (the default, steer).
                if (v !== null && v !== "" && v !== undefined && !isFollowUp(v)) throw new RpcError("followUpBehavior must be steer or queue", "invalid");
                s.followUpBehavior = isFollowUp(v) ? v : undefined;
            }
            if ("editor" in patch) {
                const editor = ref("editor");
                if (editor && !EDITOR_IDS.includes(editor)) throw new RpcError("Unknown editor", "invalid");
                s.editor = editor;
            }
            if ("autoSettleDays" in patch) {
                if (!oneOf(patch.autoSettleDays, AUTO_SETTLE_DAYS)) throw new RpcError(`autoSettleDays must be one of ${AUTO_SETTLE_DAYS.join(", ")}`, "invalid");
                s.autoSettleDays = patch.autoSettleDays;
            }
            // On is the default: stored only when off.
            if ("keepAwake" in patch) s.keepAwake = patch.keepAwake === false ? false : undefined;
        });
        if ("keepAwake" in patch) keepAwake.refresh();
        // Shorter, or on: what's idle that long settles now.
        if ("autoSettleDays" in patch) this.flags.sweep();
        this.reloadSettings();
        // Simulator or browser turned off/on, or the mode lent calls are held to changed: connected servers hear now.
        if ("simulator" in patch || "browser" in patch || "defaultMode" in patch || "allowBypass" in patch) this.machines.serverLinks?.relend();
        return this.guiSettings(cwd);
    }

    /**
     * A branch name for Home's New worktree (no session yet): the project's small model (smallModel, else a small model of
     * its model's provider), as a session's Generate would pick it. Its cost isn't a session's, so it's counted nowhere.
     */
    async suggestBranch(cwd: string, text: string): Promise<GitBranchNameInfo> {
        if (!text.trim()) throw new RpcError("Describe the work first.", "invalid");
        const settings = this.workspaces.get(cwd)?.settings ?? loadSettings(cwd, { trusted: isTrusted(cwd) });
        const none = () => new RpcError("Set a small model in Settings to suggest branch names.", "no_model");
        // The small model set, on whichever provider (Claude Code and Codex answer one-offs too); one whose provider is gone is skipped.
        const set = settings.smallModel ? resolveModelInfo(settings.smallModel) : undefined;
        let target = set && (await clientFor(set.provider).then((client) => ({ model: set, client }), () => undefined));
        if (!target) {
            const main = this.projectModel(cwd);
            if (!main) throw none();
            const model = smallModelFor(main.provider, this.listings) ?? main;
            target = { model, client: await clientFor(model.provider).catch(() => { throw none(); }) };
        }
        const { model, client } = target;
        const res = await client
            .stream(
                // A CLI starts a process of its own for it: a few seconds more than an API call.
                { model, system: BRANCH_NAME_SYSTEM, messages: [{ role: "user", content: [{ type: "text", text: redact(branchPrompt(text)) }] }], tools: [], maxTokens: 100, effort: "low", lightweight: true, signal: AbortSignal.timeout(isAgentBackend(client) ? 60_000 : 30_000) },
                () => {},
            )
            .catch((e) => {
                // It runs whole turns only (an ACP agent, Antigravity).
                if (e instanceof WholeTurnsOnly) throw new RpcError(`${providerLabel(model.provider)} can't suggest branch names. Choose ${set === model ? "another" : "a"} small model in Settings.`, "no_model");
                // The provider's own words (a timeout's "aborted") go to the log, as a session's drafts do (runtime.ts).
                this.failed(`Suggest a branch name: ${(e as Error)?.message ?? e}`, e);
                throw new RpcError(DRAFT_FAILED["suggest branch names"], "draft_failed");
            });
        const branch = branchName(textOf(res), worktreeSettings(settings).branchPrefix);
        if (!branch) throw new RpcError(DRAFT_FAILED["suggest branch names"]);
        return { branch, model: modelRef(model) };
    }

    /** The model a project works with: its settings' (or this server's), else the first there is. */
    private projectModel(cwd: string): ModelInfo | undefined {
        const settings = this.workspaces.get(cwd)?.settings ?? loadSettings(cwd, { trusted: isTrusted(cwd) });
        return (settings.model && resolveModelInfo(settings.model)) || (this.fallbackModel && resolveModelInfo(this.fallbackModel)) || defaultModelFrom(this.listings) || undefined;
    }

    async commandProvider(cwd: string): Promise<string | undefined> {
        const usable = async (ref: string | undefined) => {
            const model = ref && resolveModelInfo(ref);
            if (!model) return undefined;
            try {
                await clientFor(model.provider);
                return model.provider;
            } catch {
                return undefined;
            }
        };
        // A new session falls back when its configured model is unavailable; Home must check that provider's commands.
        const settings = this.workspaces.get(cwd)?.settings ?? loadSettings(cwd, { trusted: isTrusted(cwd) });
        const provider = await usable(settings.model ?? this.fallbackModel);
        if (provider) return provider;
        const model = defaultModelFrom(this.listings) ?? defaultModelFrom(await this.refreshListings());
        return usable(model && modelRef(model));
    }

    private homeSkillCache = new Map<string, { at: number; skills: Skill[] }>();
    /** A project no session has open (Home's composer): its skills, read at most every couple of seconds. */
    private homeSkills(cwd: string): Skill[] {
        const hit = this.homeSkillCache.get(cwd);
        if (hit && Date.now() - hit.at < 2000) return hit.skills;
        const skills = loadSkills(cwd, isTrusted(cwd));
        if (this.homeSkillCache.size > 50) this.homeSkillCache.clear();
        this.homeSkillCache.set(cwd, { at: Date.now(), skills });
        return skills;
    }

    /** With `provider`, the commands that agent CLI runs itself too (those it last listed). */
    commandsFor(cwd: string, provider?: string): CommandInfo[] {
        const builtin: CommandInfo[] = [
            { name: "compact", description: "Summarize the conversation to free up context", args: "[instructions]", noAttachments: true },
            { name: "init", description: "Create a CAVVY.md with notes about this codebase" },
            { name: "review", description: "Review the current changes (or a PR number) for bugs", args: "[pr|focus]" },
            { name: "goal", description: "Keep working until a condition holds (/goal clear stops)", args: "[condition]" },
            { name: "trust", description: "Trust this folder yourself (MCP approvals, diagnostics after edits)", noAttachments: true },
            { name: "model", description: "Switch the model" },
            { name: "mode", description: "Switch the permission mode" },
            { name: "rewind", description: "Go back to before an earlier prompt" },
            { name: "fork", description: "Continue in a new session from the latest response, keeping this one as it is" },
            { name: "btw", description: "Ask about this session in a side chat, without adding to it", args: "<question>", noAttachments: true },
            { name: "mcp", description: "MCP servers: status, approval, reconnect", args: "[server]" },
            { name: "tasks", description: "Background work: sub-agents, shells, monitors and delegated tasks (/tasks stop stops them)", args: "[stop <task-id|all> | restart]" },
            { name: "rename", description: "Rename this session", args: "<title>" },
            { name: "new", description: "Start a new session in this project" },
            { name: "export", description: "Copy the conversation as markdown" },
            { name: "settings", description: "Open settings" },
            { name: "theme", description: "Pick a theme for the window" },
            { name: "plugin", description: "Browse, install and manage plugins" },
            { name: "cost", description: "Tokens and cost by model, and your plan's limits" },
            { name: "context", description: "How full the context window is, and your plan's limits" },
            { name: "loop", description: "Run a prompt now and then every interval (default 10m); /loop stop stops it", args: "[interval] <prompt>", noAttachments: true },
            { name: "schedules", description: "This session's schedules (pause, run or delete them above the message box)", args: "[pause|resume|delete|run <id>]", noAttachments: true },
        ];
        const ws = this.workspaces.get(resolve(cwd));
        // Before a session opens the project, its commands are read from disk (the home screen checks a /word against them).
        const custom = (ws?.commands ?? loadCustomCommands(resolve(cwd), isTrusted(resolve(cwd)))).map((c) => ({ name: c.name, description: c.description || `Custom command (${c.source})`, args: c.argumentHint, custom: true }));
        const taken = new Set([...builtin, ...custom].map((c) => c.name));
        const skills = (ws?.freshSkills() ?? this.homeSkills(resolve(cwd)))
            .filter((s) => s.userInvocable && !taken.has(s.name))
            .map((s) => ({ name: s.name, description: s.description, args: s.argumentHint, skill: true }));
        // Connected MCP servers' prompts (mcp__server__prompt), once a session has the project open.
        const named = new Set([...taken, ...skills.map((s) => s.name)]);
        const prompts = (ws?.mcp.promptCommands() ?? []).filter((p) => !named.has(p.command)).map((p) => ({ name: p.command, description: p.description, ...(p.args ? { args: p.args } : {}) }));
        const own = new Set([...named, ...prompts.map((p) => p.name)]);
        const name = provider ? (getProvider(provider)?.name ?? provider) : "";
        // All Codex reports are its skills (skills/list), for the $ menu too.
        const skill = baseCli(provider) === "codex";
        const cli = [...(this.cliCommands(provider, cwd) ?? [])].filter((n) => !own.has(n)).map((n) => ({ name: n, description: `${name}'s own ${skill ? "skill" : "command"}`, ...(skill ? { skill } : {}) }));
        return [...builtin, ...custom, ...skills, ...prompts, ...cli];
    }

    // -----------------------------------------------------------------------
    // Requests

    async handle<M extends Method>(client: EngineClient, method: M, raw: unknown): Promise<Methods[M]["result"]> {
        if (this.stopping) throw new RpcError("Cavvy server is stopping.", "stopping");
        const p = raw === undefined ? {} : fields(raw);
        // Not read as none given: some calls do more without (servers.sync, every server).
        if (!p) throw new RpcError("params must be an object", "invalid");
        // A fork shown before it's made (session.fork's `soon`): what's asked of it, once it is.
        const making = typeof p.id === "string" ? this.forking.get(p.id) : undefined;
        if (making) await making;
        return await this.dispatch(client, method, p);
    }

    /** Answers `method` with its handler (src/server/rpc/). */
    private async dispatch<M extends Method>(client: EngineClient, method: M, p: Record<string, unknown>): Promise<Methods[M]["result"]> {
        if (!Object.hasOwn(handlers, method)) throw new RpcError(`Unknown method ${String(method)}`, "unknown_method");
        return await handlers[method](this, client, p);
    }
}

// ---------------------------------------------------------------------------
