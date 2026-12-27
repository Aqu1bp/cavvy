// One live session in the GUI server: the agent, its tools and permissions,
// and the session's timeline, kept up to date from the agent's events and
// sent to every GUI window that has the session open. The terminal app does
// the same work in ui/app.ts; this is its counterpart without a terminal.

import { retryWords } from "../agent/retry-words";
import { NO_SCHEDULES, SessionSchedules, type ScheduleAction } from "../agent/schedule-host";
import { CRON_TOOLS, jobLine } from "../agent/schedule-tools";
import { THEME_TOOLS } from "../themes/tools";
import type { ThemeEntry } from "../themes/format";
import type { ThemeReplaced } from "./protocol";
import { SESSION_TOOLS } from "../tools/session-tools";
import { SUGGEST_TOOLS } from "../tools/suggest-tools";
import { NOTE_TOOLS } from "../tools/suggestion-note-tools";
import { applyAction, knownNote, knownRefusal, pendingCount, refusal, shownSuggestions, SUGGEST_LIMITS, SuggestionError, type SuggestHost, type SuggestionInput, type SuggestionRecord } from "../agent/suggestions";
import type { SuggestionAction, SuggestionState } from "./protocol";
import { appPeers } from "./session-peers";
import type { LiveTurn, PeerStep } from "../agent/peers";
import type { ScheduledJob } from "../agent/schedule";
import { GIT_TOOL_HEADINGS } from "../tools/git-tools";
import { GITHUB_TOOL_HEADINGS } from "../tools/github-tools";
import { BROWSER_TOOL_HEADINGS } from "../tools/browser-tools";
import { BrowserSession } from "../browser/session";
import { SimulatorSession } from "../simulator/session";
import { SIMULATOR_TOOL_HEADINGS } from "../tools/simulator-tools";
import { COMPUTER_TOOL_HEADINGS } from "../tools/computer-tools";
import { WakeQueue, WatcherMap, formatWakes, stopWatchers, wakeDisplay, wakesFrom, type Wake } from "../agent/wakes";
import { turnDuration } from "./duration";
import { existsSync, readFileSync, realpathSync } from "fs";
import { basename, dirname, join } from "path";
import { localFolderOf, sharedLocal } from "../config/shared-local";
import { Agent, writesOf, type Admission, type Admitted, type AgentEvent, type PermissionRequest, type PermissionResponse, type TurnEndReason } from "../agent/agent";
import { digestToolState, lastPlanCall, latestCheckpointOf } from "../agent/history-digest";
import { backendsIn, canonical, FileHistory, promptNotes, resetToolState, resetToolStateTo, rewindTargets, untrackedChangesNote } from "../agent/checkpoints";
import { canUndoRestore, changedBy, dropUndo, lastUndo, planFileRestore, restoreFiles, undoRestore, type FileRestorePlan } from "../agent/rewind-files";
import { beforeFork, forkCut, isForkTarget } from "../agent/fork";
import { forkReminder, sideChatReminder, sinceReminder, type ParentNow, type SideChatOrigin } from "../agent/side-chat";
import { fireHooks, type HookEvent } from "../agent/hooks";
import { backgroundWork, canAnswerOneOff, GoalController, goalClearedNotice, limitedCodexGoal, loopGoalDropped, nativeGoalBack, nativeGoalEnd, nativeGoalLeft, nativeGoals, nativeGoalStatus, nativeGoalView, parseGoalCommand, queuedGoalSet, sessionTokens, type NativeGoal } from "../agent/goal";
import { sessionHookServices, sessionStartHooks } from "../agent/session-hooks";
import { Session, type TurnNotice } from "../agent/session";
import { buildSystemPrompt } from "../agent/system-prompt";
import { INIT_PROMPT, reviewPrompt } from "../commands/index";
import { asWords, expandCommand, pluginCommandFor, slashCommand } from "../commands/custom";
import { addPermissionRule, loadScopeChecked, updateSettings, worktreeSettings, isEffort, type Effort, type Settings } from "../config/settings";
import { MODE_INFO, modeAllowed, PERMISSION_MODES, type PermissionMode } from "../permissions/modes";
import { onServer } from "../servers/role";
import { getServer } from "../servers/store";
import { findRecipe, signInRecipes } from "../agent/sign-in-recipes";
import { SessionSignIns, signInAction, signInAsks, type SignInAnswer, type SignInRequest } from "../agent/sign-ins";
import { SERVER_TOOL_NAMES, SERVER_TOOLS, servedServerName } from "../tools/server-tools";
import type { ConfirmRequest } from "../tools/types";
import { PermissionChecker } from "../permissions/checker";
import { AutoClassifier, REVIEW_REQUEST, reviewText, type ReviewStage } from "../permissions/classifier";
import { toolPath } from "../permissions/rules";
import { BUILTIN_TOOLS, offered } from "../tools/index";
import { skillTool } from "../tools/skill-tool";
import { partialInput, PARTIAL_SCAN } from "../tools/partial-input";
import { formatSkill, skillMentions, withSkills } from "../agent/skills";
import { cliRunsSkill, cliRunsSkills } from "../backends/native-skills";
import { loadsPluginsNatively, onlyPluginHooks, runsPluginCommand, sessionHookSettings, withoutPluginHooks } from "../plugins/native";
import { childEnv, killAllShells, runShell } from "../tools/bash";
import { stoppedMonitorNote } from "../tools/monitor";
import type { Sampler, Tool, ToolResult, ToolState } from "../tools/types";
import { isShellTool } from "../tools/types";
import { availableSearchBackend, formatHits, searchWeb } from "../tools/web-tools";
import { clientFor, defaultModelFrom, lookupModel, resolveModelInfo, reviewTarget, smallModelFor } from "../providers/models";
import { fallbackNotice, unavailableReason } from "../providers/model-refs";
import { costOf } from "../providers/pricing";
import { isAgentBackend, type BackendWake, type BackgroundStop } from "../backends/types";
import { WholeTurnsOnly } from "../backends/one-off";
import { DECLINED } from "../backends/claude-code";
import { SessionBackground } from "../agent/background";
import { answersPlan, askedHeading, askedText } from "../agent/asked";
import { getProvider, providerLabel, resolveBaseUrl } from "../providers/registry";
import { agentCli, baseCli, steersMidTurn, type AttachmentKind } from "../backends/defs";
import { IMAGE_KEY, imageKey, keepImages, readKept, toolImagesDir } from "./tool-images";
import { sessionCompactAt } from "../backends/compact-at";
import { account, accountSwitch, removedAccount, removedAccountNote, switchHow } from "../providers/accounts";
import { attachmentsNote, readsPdf } from "../providers/files";
import { continuationGroups, modelRef, parseModelRef, textOf, toolCallsOf, assistantText, type AttachedPart, type ImagePart, type Message, type ModelInfo, type ProviderClient, type ToolCallPart, type UserContent } from "../providers/types";
import { expandMentions } from "../ui/mentions";
import { expandMcpMentions } from "../mcp/mentions";
import type { McpAsker } from "../mcp/elicitation";
import { notifyAfterMs } from "../ui/notify";
import { displayPath, isInside, noRoom } from "../util/files";
import { gitBranch, headBranch } from "../util/git";
import { pathSettling } from "../util/env";
import { HIDDEN_CHANGE, hidesChange } from "../util/hidden-change";
import { redact, redactPrefix, lineRedactor } from "../util/redact";
import { redactedReport } from "../lsp/diagnostics";
import { trustedByUser } from "../config/trust";
import { answerAttachments, attachedLabel, attachedPrompt, fileSaver, toWire, type AnswerAttach } from "./attachments";
import { followUpDefault, loadQueue, saveQueue, type FollowUp } from "../agent/queue-store";
import { RpcError } from "./rpc-error";
import { fileDiff, textOf as bufText, trimInput } from "./diffs";
import { gitChanges, gitLog, replyLines } from "./git-changes";
import { GitHandles, redactedError } from "./git-handles";
import { sameFolder, sessionWorktree, sessionWorktrees, workingWorktree } from "./session-worktrees";
import { applyVisiblePlaces, turnInPlace } from "../agent/turn-places";
import { excludeManagedWorktrees, mainCheckoutOf, readMarker } from "./worktrees";
import { gitPublishInfo, gitPublish, gitPrState } from "./git-publish";
import { COMMIT_MESSAGE_SYSTEM, gitCommit, gitCommitPrompt } from "./git-commit";
import { BRANCH_NAME_SYSTEM, branchName, branchPrompt, DRAFT_FAILED, gitPrPrompt, parsePrText, PR_TEXT_SYSTEM, type DraftWhat } from "./git-generate";
import { AGENT_KEPT, agentFromCall, agentHead, agentStep, agentsFromTurns, cutOffPrompt, INTERRUPTED, isPrompt, leftAsLogged, runsAgent, promptKey, promptPlace, promptText, liveNotice, noticeBlock, readSegments, replay, resultPatch, shownStep, STEERING, toolBlockFromCall, UiLog, uiLogFile, withoutActionsNote, type AgentHead, type Segment, type ToolMeta } from "./history";
import { TurnSnapshots } from "../agent/turn-snapshots";
import { callText, claim, detachedOfItsOwn, lastMoved, MADE_SLACK_MS, madeByHow, madeBySession, madeWorktrees, onBranchOfItsOwn, ownedPath, sameMade, startCommit, worktreeNow, type CallWindow, type MadeRank, type MadeWorktree } from "../agent/worktree-owners";
import { IdleCompactTimer } from "../agent/idle-compact";
import type {
    AgentRun,
    AgentsMore,
    DiffHunk,
    BackgroundTaskInfo,
    Block,
    ChangesInfo,
    GitChangesInfo,
    TurnPlace,
    SessionWorktreeInfo,
    GitCommitHead,
    GitCommitInfo,
    GitCommitMessageInfo,
    GitPrTextInfo,
    GitBranchNameInfo,
    GitPublishRequest,
    GitPrInfo,
    GitScope,
    GitLogEntry,
    EffortLevel,
    Interaction,
    InteractionResponse,
    ModelSummary,
    PermissionInteraction,
    PlanLink,
    PlanRef,
    QueuedMode,
    RewindPlanInfo,
    RewindResult,
    RewindTargetInfo,
    SessionOp,
    SessionSnapshot,
    SessionResumed,
    SessionTurnsPage,
    SessionState,
    SessionStatus,
    WorkingIn,
    ToolBlock,
    ToolCategoryId,
    Turn,
    TurnStatus,
    WireFile,
    NoticeData,
    StoppedTask,
} from "./protocol";
import type { PeerBlock, SessionFindMatch } from "./protocol";
import { applyOp, coalesce, findBlock, findTurn, lastProgress, type SessionView } from "./timeline";
import { planName } from "./plans";
import type { Engine, Workspace } from "./engine";
import { MCP_SERVER_NAME } from "../agent/delegation";
import { numberedTitles, titlesByNumber } from "./title-queue";
import { SecretStore, secretValueError } from "../agent/secrets";
import { endLeftRunning, leftNotice, SESSION_VAR } from "../util/session-processes";
import { MAX_RESTART_RESUMES } from "./working";
import { findBefore, type FindCache } from "./find";
import { nextSlice } from "../util/slices";
import { cardOf } from "../../gui/src/lib/cards";
import { agentHeadOf, headOf, TurnStore, type StoredAgent, type StoredTurn } from "./turn-store";

/** What a session is told when it carries on after Cavvy restarted under it, and what its turn is called. */
export const RESTART_PROMPT = "Cavvy restarted while you were working, which cut your last turn off. A tool call that shows as declined at that moment was dropped by the restart, not refused by the user: make it again if you still need it. Continue where you left off.";
export const RESTART_LABEL = "Continued after a restart";

/**
 * What a window is sent of a session's sub-agents with `turns`, the turns it's sent: those of these turns, and any still
 * running, whole; the others as the list of them shows them (AgentRun.partial), their steps, instructions and report
 * left to come with their turns or on their own. A long Claude Code session opened with every sub-agent it ever ran:
 * 73 of the 75 MB it sent. `all`: every turn is sent, so every sub-agent is whole.
 */
export function agentsFor(agents: readonly AgentRun[], turns: readonly Turn[], all: boolean, whole: (a: AgentRun) => AgentRun = (a) => a, folded?: ReadonlySet<string>): { agents: AgentRun[]; more?: AgentsMore } {
    const ids = new Set(turns.map((t) => t.id));
    const sent: AgentRun[] = [];
    const more: AgentsMore = { count: 0, failed: 0 };
    for (const a of agents) {
        if (a.status === "running" || a.status === "waiting") sent.push(sentAgent(whole(a)));
        // Of a turn sent with its work folded: its row is in that work, and comes whole with the turn (session.turn).
        else if (folded?.has(a.turnId)) sent.push(listedAgent(a));
        else if (all || ids.has(a.turnId)) sent.push(sentAgent(whole(a)));
        // One a background task is (its row is the task's): as its list shows it.
        else if (a.taskId) sent.push(listedAgent(a));
        // The rest only counted: its Finished fold asks for them (session.agentList). Every one of them listed was
        // most of what a long Claude Code session sent as it opened (232 of 576 KB at 30,000 items).
        else {
            more.count++;
            if (a.status === "failed") more.failed++;
        }
    }
    return { agents: sent, ...(more.count ? { more } : {}) };
}

/** What an edit's input says that its diff shows too: the text it wrote, and what it replaced with what. */
const EDIT_CONTENT = ["content", "old_string", "new_string", "edits", "new_source"];

/**
 * Blocks as a window is sent them whole (a turn it opens with or pages in, a sub-agent): an edit whose change is in
 * its diff without the same change again in its input. Its card shows the diff, and its input only when there's no
 * diff (gui/src/components/blocks/Activity.tsx EditCard). A whole file written was sent twice: a heavy session's turn
 * of 1 MB had 223 KB of it. Changes the blocks given: a copy's.
 */
/**
 * A finished turn's thoughts without their text, as a window is sent the turn whole: a thought's row shows how long it
 * took, and its text only opened (gui/src/components/blocks/Activity.tsx Thinking), which asks for it (session.block).
 * Find doesn't search them. 159 of the 414 KB a heavy session sent as it opened. Changes the blocks given: a copy's.
 */
export function omitThinking(blocks: Block[]): Block[] {
    for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i]!;
        if (b.t === "thinking" && b.text) blocks[i] = { ...b, text: "", omitted: true };
    }
    return blocks;
}

/** The ids of those of these turns sent folded. */
function foldedIds(turns: readonly Turn[]): Set<string> | undefined {
    const ids = turns.filter((t) => t.folded).map((t) => t.id);
    return ids.length ? new Set(ids) : undefined;
}

/** Longer than this, an input's value or a tool's output isn't sent with folded work (it's read opened). */
const FOLDED_KEEPS = 200;

/**
 * A finished turn's work as a window that folds it is sent it (session.open's `fold`): what's shown with it folded and
 * no more. Its plans and answered questions (cards outside the work), each call's name, status, summary and short values, an output that short
 * (a command still running in the background says so in it: TurnView stoppedText), a diff's counts and its first change
 * (the changes card says where each file changed). What its rows show opened comes with the turn whole (session.turn),
 * as its work is shown. Changes the blocks given: a copy's. Whether it left anything out.
 */
export function foldWork(blocks: Block[]): boolean {
    let left = false;
    for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i]!;
        if (b.t !== "tool" || cardOf(b) === "plan" || cardOf(b) === "answer") continue;
        const t = { ...b };
        if (t.output !== undefined && t.output.length > FOLDED_KEEPS) delete t.output;
        if (t.progress !== undefined) delete t.progress;
        if (t.diagnostics !== undefined) delete t.diagnostics;
        if (t.input) {
            const input: Record<string, unknown> = {};
            for (const [k, v] of Object.entries(t.input)) if ((typeof v === "string" ? v.length : JSON.stringify(v)?.length ?? 0) <= FOLDED_KEEPS) input[k] = v;
            t.input = input;
        }
        if (t.diff?.hunks.length) t.diff = { ...t.diff, hunks: firstChange(t.diff.hunks) };
        if (JSON.stringify(t).length < JSON.stringify(b).length) {
            blocks[i] = t;
            left = true;
        }
    }
    return left;
}

/** A diff's hunks up to its first changed line (where firstChangedLine finds it). */
function firstChange(hunks: DiffHunk[]): DiffHunk[] {
    for (const h of hunks) {
        const i = h.lines.findIndex((l) => l.t !== "ctx");
        if (i >= 0) return [{ ...h, lines: h.lines.slice(0, i + 1) }];
    }
    return [];
}

/** A copy of a sub-agent whole, as a window is sent it. */
function sentAgent(a: AgentRun): AgentRun {
    const c = structuredClone(a);
    slimEdits(c.blocks);
    return c;
}

export function slimEdits(blocks: Block[]): Block[] {
    for (const b of blocks) {
        if (b.t !== "tool" || !b.diff || !b.input || cardOf(b) !== "edit") continue;
        if (!EDIT_CONTENT.some((k) => k in b.input!)) continue;
        const input = { ...b.input };
        for (const k of EDIT_CONTENT) delete input[k];
        b.input = input;
    }
    return blocks;
}

/** A sub-agent as its row in the Agents list shows it, without its steps, instructions and report (AgentRun.partial). */
export function listedAgent(a: AgentRun): AgentRun {
    const { blocks: _b, prompt: _p, report: _r, ...listed } = a;
    return { ...structuredClone(listed), blocks: [], partial: true as const };
}

/**
 * `sliceMs`: how long putting turns in the store (storeOlderSoon) works before it lets the server get on with the rest.
 * (Tests set it to 0: a turn at a time.)
 */
export const turnStoring = { sliceMs: 8 };
/** And the rest a part of about this many messages at a time (buildHead). */
const HEAD_PART = 500;

/** Where each prompt of `messages` is (a user's message a turn starts at), before `end`. */
function promptIndices(messages: readonly Message[], end = messages.length): number[] {
    const out: number[] = [];
    for (let i = 0; i < end; i++) {
        const m = messages[i]!;
        if (m.role === "user" && (m.meta?.kind ?? "prompt") === "prompt") out.push(i);
    }
    return out;
}

/** Where the last `n` prompts start, when there are more than `n` (else undefined: it's built whole). */
function lastPromptsFrom(messages: readonly Message[], n: number): number | undefined {
    const at = promptIndices(messages);
    return at.length > n ? at[at.length - n] : undefined;
}

/** The first turn's prompt among `messages` (replay starts one at each of these kinds), as firstPrompt gives it. */
function firstPromptIn(messages: readonly Message[]): string | undefined {
    for (const m of messages) {
        if (m.role !== "user") continue;
        const kind = m.meta?.kind ?? "prompt";
        if (kind === "prompt" || kind === "command" || kind === "wake") return reviewGist(promptText(m));
    }
    return undefined;
}

/** How many prompts come before `end`. */
function promptsBefore(messages: readonly Message[], end: number): number {
    return promptIndices(messages, end).length;
}

/** `tailFirst`: a compacted session opened the first time has its last segment's turns built first (tests turn it off). */
export const turnBuilding: { tailFirst: boolean; tailPrompts: number; held?: Promise<unknown> } = {
    tailFirst: true,
    /** A one-segment session built from its logs, with more prompts than this: those last ones' turns built first (tailAt). */
    tailPrompts: 100,
    /** Tests: the earlier turns (buildHead, buildEarlier) aren't begun until this settles. */
    held: undefined,
};
/**
 * `ms`: how long what Find searches is kept after it was last used: 30 MB for a 100,000-item session, worked out again
 * (a slice at a time, 2.4 s for that session on an M5) when Find is used after. (Tests set it low.)
 */
export const findKeeping = { ms: 2 * 60_000 };

/**
 * A long session keeps its latest this many turns built (beyond them, each only as its head: turn-store.ts): the one
 * under way and those a change most likely reaches. Any other is read from the store when it's sent.
 */
const KEEP_BUILT = 20;
/** And this many more changed since (a late tool result, a sub-agent finishing in an earlier turn). */
const EXTRA_BUILT = 50;
/**
 * `turns`: a session opened from its store reads this many of its last turns' heads (TurnStore.read), what a window
 * opens with at most (gui/src/state/app.ts OPEN_TURNS); the rest as they're asked for (readStored). (Tests set it low.)
 */
export const storedFirst = { turns: 100 };
/** What of the first prompt the index keeps: titles take 120 characters of it, and every open reads it. */
const FIRST_KEPT = 4000;

/**
 * How much of what was last sent each session keeps for a window whose connection dropped (Runtime.resume), about: past
 * this, a snapshot is as small (a window opens with 64 KB of turns: gui/src/state/app.ts OPEN_BYTES).
 */
const RESUME_BYTES = 64 * 1024;
/** Files a rewind lists, at most (the rest are counted). */
const REWIND_LISTED = 300;

/** A session's turns rebuilt (a rewind): the windows are sent this many of the latest, as a session opens with. */
const RESET_TURNS = 100;
/** How soon a change goes out to the GUI: a tool's start or end, a question, a status. */
const FLUSH_MS = 24;

/** Words in a session no window has on screen: the session and its row go on as they are, and this wakes the window less. */
const HIDDEN_FLUSH_MS = 500;

/**
 * How soon an op must be out: text can wait a little (more where no window shows it), anything else hardly, and what
 * the person waits for (a question for them, a turn starting or ending, one stopped by Esc) not at all, going with what
 * else the same task sends.
 */
export function opDelay(o: SessionOp, shown: () => boolean): number {
    if ((o.op === "state" && ("interactions" in o.patch || "status" in o.patch)) || (o.op === "turn.patch" && "status" in o.patch) || o.op === "turn") return 0;
    if (o.op === "append" || o.op === "agent.append") return shown() ? FLUSH_MS : HIDDEN_FLUSH_MS;
    return FLUSH_MS;
}
/** A tool call still under way is written to the UI log this often at most (its end at once): ops come every flush. */
const LIVE_STEP_MS = 2000;
/** How long after a reply a run still going reads as "Working" (SessionRuntime.replyOver). */
const REPLY_OVER_MS = 1000;

interface Pending {
    interaction: Interaction;
    resolve: (r: InteractionResponse | undefined, attached?: AttachedPart[]) => void;
    /** A question whose answer can carry attachments, and how they reach the agent. */
    attach?: AnswerAttach;
}

interface Queued {
    id: number;
    text: string;
    attachments?: AttachedPart[];
    /** Sent as a message even though it starts with a /word. */
    literal?: boolean;
    /** Join the running turn at its next step, or wait for it to end. */
    mode: FollowUp;
    /** Restored after a restart: it waits for the user (Send now) rather than run on its own. */
    held?: boolean;
    /** With attachments, on its way into the running turn: it stays queued until that has it (steerAttached). */
    sending?: boolean;
    /** Its UserPromptSubmit hooks went ("go"), with what they added: not run again, should it go as a prompt of its own. */
    admitted?: { context?: string };
    /** Held because the account this session used for this CLI (its provider id) was removed: picking one sends it (#410). */
    account?: string;
    /** Steered in, but not taken before the stop (unsteered): still shown in the conversation till the turn has stopped, not in the queue. */
    steer?: boolean;
}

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

/** A slash command or `!command`, as dispatch reads it: the server runs it, so it isn't sent as a prompt. */
function isCommand(q: Queued): boolean {
    if (q.literal) return false;
    return (q.text.trim().startsWith("!") && !q.attachments?.length) || slashCommand(q.text) !== undefined;
}

/** A call whose result is its sub-agent's report: a Task's, or a Skill's that ran (a failed one's says why it didn't). */
function reportsAgent(name: string, isError: boolean | undefined): boolean {
    return name === "Task" || (name === "Skill" && !isError);
}

/** The slash commands the server runs itself (the GUI runs the others). */
const SERVER_COMMANDS = new Set(["compact", "init", "review", "loop", "schedules", "goal", "trust", "btw"]);

/** A session title as it's stored: one line, 120 characters at most ("" if there's nothing left). */
export function cleanTitle(title: string): string {
    return title.replace(/\s+/g, " ").trim().slice(0, 120);
}

const NO_MODEL = "No model is selected. Add an API key in Settings → Providers, then pick a model.";

/** What a session's title is asked to be. */
const TITLE_RULES = 'saying what\'s asked for in 2 to 6 words, as in "Fix login redirect on Safari". Sentence case, no quotes, no Markdown, no trailing punctuation.';

/** A model's answer as a title: its first line, without a label, marks or the quotes around it; undefined when it's a paragraph. */
export function modelTitle(raw: string | undefined): string | undefined {
    const title = raw
        ?.replace(/<[^>]*>/g, "")
        .split("\n")
        .map((l) => l.trim())
        .find(Boolean)
        ?.replace(/`/g, "")
        .replace(/^[*#\s]+/, "")
        .replace(/^(session\s+)?(title|name):[*\s]*/i, "")
        .replace(/[*.\s]+$/, "")
        // Only a pair around all of it: a word quoted at its end keeps both.
        .replace(/^(["'])((?:(?!\1).)*)\1$|^“([^“”]*)”$/, "$2$3")
        .replace(/[*.\s]+$/, "");
    return title && title.split(/\s+/).length <= 12 ? cutTitle(title) : undefined;
}

/** `t` in 60 characters, cut at a word. */
function cutTitle(t: string): string {
    if (t.length <= 60) return t;
    const cut = t.slice(0, 60);
    const space = cut.lastIndexOf(" ");
    return `${(space > 30 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

/**
 * The conversation as a title is made from: its first request, then the latest of what was said (newest last), each
 * line marked with who said it. Text only: no tool calls or results, no system reminders. Empty with nothing said.
 */
export function conversationGist(messages: readonly Message[], max = 4000): string {
    const said = messages
        .map((m) => ({ who: m.role === "user" ? "User" : "Assistant", text: m.content.map((p) => (p.type === "text" ? p.text : "")).join("\n").replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").replace(/\s+/g, " ").trim() }))
        .filter((m) => m.text);
    if (!said.length) return "";
    const line = (m: (typeof said)[number], n: number) => `${m.who}: ${m.text.length > n ? `${m.text.slice(0, n)}…` : m.text}`;
    const first = said[0]!.who === "User" ? line(said[0]!, 800) : "";
    const latest: string[] = [];
    let room = max - first.length;
    for (let i = said.length - 1; i >= (first ? 1 : 0) && room > 100; i--) {
        const l = line(said[i]!, Math.min(600, room - 20));
        latest.unshift(l);
        room -= l.length + 1;
    }
    return [first && `First request:\n${first}`, latest.length ? `Latest:\n${latest.join("\n")}` : ""].filter(Boolean).join("\n\n");
}

/** A first message that's only a greeting, a thanks, a yes or a test: nothing to name a session after. */
const SMALL_TALK = /^(h(i+|ello|ey+|iya|owdy)|yo|sup|hola|greetings|good (morning|afternoon|evening|day)|thanks?( you)?( so much| a lot)?|thx|ty|ok(ay)?|k|cool|nice|great|yes|no|yep|nope|sure|test(ing)?|ping|hm+|\?+)(\s+(there|all|everyone|again|claude|cavvy|buddy|friend|mate))?[\s!.?,:)(]*$/i;

/**
 * A prompt with the GUI's review comments (<review_comment> blocks, see gui/src/lib/review-comments.ts)
 * said in words: each comment's text, without its markup and the lines it quotes. For titles.
 */
export function reviewGist(prompt: string): string {
    return prompt.includes("<review_comment ") ? prompt.replace(/<review_comment [^>]*>\n([\s\S]*?)\n\n`{3,}diff\n[\s\S]*?<\/review_comment>/g, "$1") : prompt;
}

/** Whether a prompt says enough to name the session after (a later one is tried if not). */
export function titleWorthy(prompt: string): boolean {
    const t = prompt.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
    return t.replace(/[^\p{L}\p{N}]/gu, "").length >= 3 && !SMALL_TALK.test(t);
}

/** Title requests per session, failures included: a model that can't give one isn't asked forever. */
const TITLE_TRIES = 3;

/**
 * A title made from the prompt itself, for when no model gives one: its
 * first line that says something, cut at a word to 60 characters.
 */
export function promptTitle(prompt: string): string | undefined {
    const line = prompt
        .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "")
        .split("\n")
        // A link reads as where it goes: no scheme or www (and no "Https" once capitalized below); a quoted tag, as its name.
        .map((l) => l.replace(/^[\s#>*-]+/, "").replace(/\bhttps?:\/\/(www\.)?/gi, "").replace(/(^|\s)@"([^"]+)"/g, "$1$2").replace(/\s+/g, " ").trim())
        .find((l) => /[\p{L}\p{N}]/u.test(l));
    if (!line) return undefined;
    const t = line.length > 60 ? cutTitle(line) : line.replace(/[\s./]+$/, "");
    // A plain first word starts it in capitals, as a model's title would; not a path or a name like `src/x`.
    return /^\p{Ll}[\p{L}']*(?=[\s,:;!?]|$)/u.test(t) ? t[0]!.toUpperCase() + t.slice(1) : t;
}

/** A suggestion after a window's action on it, or why it can't be. */
export function suggestionAfter(r: SuggestionRecord | undefined, a: SuggestionAction): SuggestionRecord {
    if (!r || r.state === "withdrawn") throw new RpcError("That suggestion is gone.", "not_found");
    try {
        return applyAction(r, a);
    } catch (e) {
        if (e instanceof SuggestionError) throw new RpcError(e.message, e.code);
        throw e;
    }
}

/** What a card asks the user, in a few words, for the agent of a side chat (Runtime.doingNow). */
function askedFor(i: Interaction): string {
    switch (i.kind) {
        case "permission":
        case "confirm":
            return `permission: ${i.title}`;
        case "question":
            return `question: ${i.question}`;
        case "plan":
            return "its plan, to approve";
        case "secret":
            return `secret: ${i.name}`;
        case "signin":
            return `sign-in${i.name ? `: ${i.name}` : ""}`;
    }
}

/** What goes beside a message, from several places. */
const joined = (...parts: (string | undefined)[]) => parts.filter(Boolean).join("\n\n") || undefined;

/** How long closing waits for a turn to stop on its own before noting the interrupt for it (changeable for tests). */
export const closeTiming = { turnMs: 3000 };

export function modelSummary(m: ModelInfo): ModelSummary {
    const p = getProvider(m.provider);
    return {
        ref: modelRef(m),
        provider: m.provider,
        // A removed instance by the name it had: the session still on it says whose it was.
        providerName: providerLabel(m.provider),
        ...(p ? {} : { unavailable: true as const }),
        id: m.id,
        name: m.name ?? m.id,
        ...(m.resolvedModel ? { resolvedModel: m.resolvedModel, resolvedFor: m.resolvedFor } : {}),
        contextWindow: m.contextWindow,
        maxOutput: m.maxOutput,
        pricing: m.pricing,
        pricingEstimated: m.pricingEstimated,
        supportsImages: m.supportsImages,
        supportsPdf: readsPdf(m),
        supportsReasoning: m.supportsReasoning,
        effortLevels: m.effortLevels,
        defaultEffort: m.defaultEffort,
        supportsFastMode: m.supportsFastMode,
        deprecated: m.deprecated,
        ...(steersMidTurn(m.provider) ? {} : { steers: false as const }),
    };
}

/** What a session made in a worktree of its own is told, with every model: the worktree starts on no branch. */
export const OWN_WORKTREE_NOTE = "This session works in a git worktree made for it, which starts on no branch (a detached HEAD). Before your first commit, create a branch named for what the change does (`git switch -c <name>`), not after the worktree's folder (named from the first message), following the repository's conventions for branch names if it has any.";
/** And the branch the user picked for it to start from: a pull request goes to that one, say, not the main branch. */
export const ownWorktreeNote = (startedOn?: string) => (startedOn ? `${OWN_WORKTREE_NOTE} The user chose \`${startedOn}\` as the branch it starts from.` : OWN_WORKTREE_NOTE);

export class Runtime {
    readonly session: Session;
    /** The session's /goal (src/agent/goal.ts). */
    readonly goal: GoalController;
    /** A turn ended with something queued; if what was queued starts no turn, the goal goes on from that end (settleGoal). */
    private goalOwed?: { reason: TurnEndReason; from: number; goal: boolean; startedAt: number };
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
    model?: ModelInfo;
    /** The model an agent CLI served for the model asked for ("claude-opus-5-5" for "opus"), from its usage. */
    private servedModel?: string;
    client?: ProviderClient;
    mode: PermissionMode;
    /** The mode it was in before it last entered plan mode (unknown when it started in plan mode). */
    modeBeforePlan?: PermissionMode;
    effort?: Effort;
    busy = false;
    lastActive = Date.now();
    /** Ready once a model has been chosen (or none could be). */
    ready: Promise<void>;

    private view: SessionView;
    private batch = 0;
    /** This runtime's own, so a window's numbers (batch) are known to be its: a session read in again starts over. */
    readonly epoch = crypto.randomUUID().slice(0, 8);
    /** The latest batches sent, up to RESUME_BYTES of them (about), for a window that missed them (resume). */
    private sentLately: { seq: number; ops: SessionOp[]; bytes: number }[] = [];
    private sentLatelyBytes = 0;
    private outbox: SessionOp[] = [];
    private flushTimer?: ReturnType<typeof setTimeout>;
    /** When the waiting ops go out (performance.now()): the soonest any of them needs to. */
    private flushDue = 0;
    private abort?: AbortController;
    private queued: Queued[] = [];
    private queueSeq = 0;
    /** How many messages the queue has sent on (runQueued): whether another took one meanwhile. */
    private queueTaken = 0;
    /** Compacts a long conversation left idle before its prompt cache expires (src/agent/idle-compact.ts). */
    readonly idleCompact = new IdleCompactTimer({
        plan: (now) => this.agent?.idleCompactPlan(now) ?? null,
        // Not on a CLI account that was removed (#410): nothing runs there.
        ready: () => this.idle && !this.closed && !this.drafting.size && !this.queued.length && !this.needsAccount(),
        run: () => void this.compact(undefined, { idle: true }).catch((e) => this.engine.failed(`session ${this.id}: idle compaction: ${(e as Error).message}`, e)),
    });
    /** The compaction running is an idle one: a message sent meanwhile cancels it and runs. */
    private idleCompacting = false;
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
    private pending = new Map<string, Pending>();
    /** Plan requests answered by taking the plan to another session. */
    private handoffs = new Set<string>();
    private ui: UiLog;
    /** A long session's turn store (turn-store.ts): its turns beyond the latest, kept there and not here. */
    private store?: TurnStore;
    /** Where each turn is in the store, as last put there. */
    private storedAt = new WeakMap<Turn, { at: number; len: number }>();
    /** Turns built that aren't among the latest (asked for since: a page, a change), oldest first. */
    private built = new Set<Turn>();
    /** Turns changed since they were last put in the store. */
    private changed = new WeakSet<Turn>();
    /**
     * Turns before this one (beyond the latest) have been let go of or are in `built`: trimBuilt looks only from here
     * on, at those that left the latest since.
     */
    private trimmedTo = 0;
    /** storeOlderSoon is putting the turns in the store (the latest call's, by number): meanwhile trimBuilt leaves them to it. */
    private storing = false;
    private storingRun = 0;
    /** The same for sub-agents: where each is whole in the store, those kept here as their head, those changed since. */
    private agentAt = new WeakMap<AgentRun, { at: number; len: number }>();
    private agentHeads = new WeakSet<AgentRun>();
    private agentChanged = new WeakSet<AgentRun>();
    /** A first open's turns before its latest segment's, while they're built (buildEarlier), and how many there are at least. */
    private earlierBuilt?: Promise<void>;
    private earlierAtLeast = 0;
    /**
     * Opened from its store: its turns before those here, and their sub-agents, not read from it yet (readStored), and
     * how many of those sub-agents failed (a window counts the ones it isn't sent: agentsMore).
     */
    private unread?: { turns: number; agents: number; failed: number };
    /** Meanwhile, the first prompt (firstPrompt), as the store has it, and each sub-agent's place among those of the store. */
    private storedFirst?: string;
    private agentPlace = new WeakMap<AgentRun, number>();
    /** Latest Find request on each connection. */
    private finding?: WeakMap<object, number>;
    /** What Find searches in each turn, worked out (find.ts), while it's being used: let go of findKeeping.ms after. */
    private findCache: FindCache = new WeakMap();
    private findForget?: ReturnType<typeof setTimeout>;
    /** Notices shown and not kept (notice()): building the turns again leaves them out, and so does the store. */
    private liveOnly = new Set<string>();
    /** Compactions so far: the transcript segment new prompts belong to. */
    private segment = 0;
    private ids = 0;
    /** A title request is running or got one; cleared when it failed, so a later prompt tries again. */
    private titleAsked = false;
    private titleTries = 0;
    /** The first prompt a title was asked about: the one to name the session after when no model will. */
    private titleFrom?: string;
    private shellTimer?: ReturnType<typeof setInterval>;
    private switching?: Promise<unknown>;
    /** Reserve this session while committing or publishing. */
    private committing = false;
    /** Reserve it while a rewind puts files back (or an Undo does): no turn starts meanwhile. */
    private restoring = false;
    private commitDone?: Promise<unknown>;
    private commitAbort?: AbortController;
    /** The title being asked for: closing the session stops it (on a CLI, its process). */
    private titleAbort?: AbortController;
    /** Being closed: it starts nothing more and sends nothing more (the session may be open again by then). */
    private closed = false;
    /** /loop, cron jobs and the resume after a usage limit (src/agent/schedule.ts). */
    readonly schedules: SessionSchedules;
    /** The next turn is a schedule's ("every 10m"), not the user's. */
    private scheduledLabel?: string;
    /** The scheduled prompt starting is the resume after a usage limit (it picks a paused goal up again). */
    private scheduledResume = false;
    /** The rewind last shown: restoring does what it showed, or nothing if the conversation moved on. */
    private rewindShown?: { id: string; index: number; message: Message; count: number; plan: FileRestorePlan };
    /** What can put the files a rewind restored back as they were, by its id (rewindUndo). */

    // What the current turn is building
    private turnId?: string;
    /** Where the running turn's messages start (its prompt, and what was sent meanwhile, from here on). */
    private runStart?: number;
    /** The running turn's prompt attachments, shown before its message is in the session (the system prompt may still be built). */
    private pendingPrompt?: { seg: number; index: number; attachments?: AttachedPart[] };
    private turnStartedAt = 0;
    /** Settles when the running turn has ended (and written how). */
    private turnDone?: Promise<void>;
    private openText?: string;
    private continuationText?: { id: string; prefix: string };
    private openThinking?: string;
    /** Blocks from the model response being streamed (dropped if it's retried). */
    private responseBlocks: string[] = [];
    /** The turn each of those is in: a message steered in while the response streamed starts a turn of its own (drainedTurn). */
    private responseTurn = new Map<string, string>();
    /**
     * The turn each steer of the run started and the messages it was, by the agent's id for it (drainQueued): one the
     * CLI never took comes back (unsteered) before the run is over (a backend decides first). Let go with the run.
     */
    private steeredTurns = new Map<number, { turnId: string; messages: Queued[] }>();
    /** Tool call id -> the turn its block is in. */
    private toolTurn = new Map<string, string>();
    /** The start of each call's arguments while they arrive, to name its file or command before they're all in (partialInput). */
    private argsSoFar = new Map<string, string>();
    /** The call whose start set the activity, and what it set it to: once it ends, its title would no longer be true. */
    private activityCall?: { id: string; label: string };
    /** A reply's text is still arriving. Not openText: a steer closes that block while the reply goes on. */
    private replyStreaming = false;
    /** Until a finished reply reads as working again (replyOver). */
    private replyTimer?: ReturnType<typeof setTimeout>;
    /** Background shell id -> the description of the call that started it, whole (a block's input is cut). */
    private shellDescriptions = new Map<string, string>();
    /** Each sub-agent's label (how its permission prompts name it) and its open text block while it writes. */
    private agentLabels = new Map<string, string>();
    private agentText = new Map<string, string>();
    /** How long that block's text was when the sub-agent's response in progress began: a retry takes out what came after. */
    private agentFrom = new Map<string, number>();
    /** Turns Claude Code or Codex answered, and the transcript segment each is in: the log keeps their steps and sub-agents (the transcript only their text). */
    private backendTurns = new Map<string, number>();
    /** Where in the log each such turn's steps go: its prompt's place, and which prompt it is. */
    private stepsAt = new Map<string, { seg: number; index: number; prompt: string }>();
    /** Their steps changed since they were written (turn id → block ids), and what was written of each (its JSON). */
    private stepsDirty = new Map<string, Set<string>>();
    private stepsLogged = new Map<string, Map<string, string>>();
    /** Their sub-agents, likewise ("" for the sub-agent itself), and what was written of each field and step. */
    private agentsDirty = new Map<string, Set<string>>();
    private agentsLogged = new Map<string, { head: Map<string, string>; blocks: Map<string, string> }>();
    /** The log's record of the turn running now (where it started): its end goes there, a steering message's turn's too. */
    private uiTurn?: { seg: number; index: number; at: number; prompt?: string };
    /** The mode it was left in, when that isn't the one it reopened in (Bypass, not taken up again): the model is told. */
    private leftIn?: PermissionMode;
    /** Opened from disk in the mode it was left in, and its model not told so yet. */
    private opened = false;

    constructor(
        private engine: Engine,
        readonly ws: Workspace,
        session: Session,
        opts: { mode?: PermissionMode; resumed: boolean; guestOf?: string; side?: SideChatOrigin },
    ) {
        this.session = session;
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
        // A long session opened before, with its logs as they were left: its turns are in its store, and its GUI log
        // is read for what the session needs while it runs, not for every step it logged.
        const store = opts.resumed ? TurnStore.of(session.path, session.meta.id, [session.path, uiLogFile(session.path, session.meta.id)]) : undefined;
        let stored = store?.read(Math.max(storedFirst.turns, KEEP_BUILT));
        // Built from its logs, one segment long (a Claude Code session never compacts here) and long: its last prompts'
        // turns first, from the end of its GUI log (UiLog.readTail), and the rest after (buildHead). Read whole, that log
        // held a 100,000-item session's first open 0.8 s (171 MB).
        let tailAt = opts.resumed && !stored && turnBuilding.tailFirst && session.segments === 1 ? lastPromptsFrom(session.messages, turnBuilding.tailPrompts) : undefined;
        this.ui = new UiLog(session.path, session.meta.id, opts.resumed && !stored && tailAt === undefined, Boolean(stored));
        if (stored) this.ui.restore(stored.ui);
        else if (tailAt !== undefined && !this.ui.readTail(`0:${tailAt}`)) {
            this.ui.readAll();
            tailAt = undefined;
        }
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
        // The worktree the agent moved to, if it's still one.
        this.workingIn = session.workdir ? this.worktreeAt(session.workdir) : undefined;
        this.placeAgent(parseModelRef(session.model ?? "")?.provider);
        this.toolState.background!.onChange(() => this.syncBackground());
        if (opts.guestOf !== undefined) {
            this.lentTo = opts.guestOf;
            this.toolState.forAnother = true;
        }
        // Its pages were on the user's Mac, which went away while it wasn't open here: its agent's next call is told (browser-tools.ts).
        if (engine.takeMacBrowserLost(this.id)) this.toolState.lentBrowserLost = "";
        // The browser exists from the start, so the window hears of the first page the agent opens (it makes no process until then).
        // For a guest session lending this Mac's browser to a server: no file: URLs, a profile of that server's own (its
        // entry here: a server removed and another added under its name starts with no cookies, one put back with Undo
        // keeps them), and all traffic proxied through the server's SOCKS5 forward.
        this.toolState.browser = new BrowserSession({
            root: ws.cwd,
            settings: () => this.settings(),
            refuse: (url, approved) => this.checker.urlRefusal(url, approved),
            far: engine.away,
            ...(opts.guestOf !== undefined
                ? {
                      allowFile: false,
                      profile: lentProfile(opts.guestOf),
                      proxy: engine.serverProxy(opts.guestOf),
                      onInUse: () => engine.guestTouched(this),
                      pool: { idleMs: engine.guestIdleMs },
                  }
                : {}),
        });
        this.toolState.browser.onChange(() => this.engine.sendBrowser(this.id, this.browser.state()));
        // So does the simulator, so the window hears when the agent starts or uses one (it starts nothing until then).
        this.toolState.simulator = new SimulatorSession({ settings: () => this.settings(), started: (udid, asked) => this.engine.simulatorStarted(udid, this.ws.cwd, asked) });
        // On a server: tools it hasn't got and another of the user's machines lends it (its Mac's simulators). Kept for
        // as long as the session, so a call made after the Mac has left is told that, not that there are no simulators.
        if (engine.away) this.toolState.lends = { call: (tool, input, signal, decided) => engine.borrow(this, tool, input, signal, decided) };
        this.toolState.simulator.onChange(() => this.engine.sendSimulator(this.id, this.simulator.state()));
        this.toolState.secrets!.onChange(() => this.setState({ secrets: this.toolState.secrets!.names() }));
        // The user's servers, for an agent to set one up or add one: from their own machine only (a server reaches no other machine of theirs).
        if (!engine.away) this.toolState.servers = engine.serverSetup();
        this.schedules = new SessionSchedules({
            session: () => this.session,
            settings: () => this.settings(),
            idle: () => this.schedulable(),
            identity: () => this.limitIdentity(),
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
        this.toolState.wakes!.onReady(() => this.wake());
        // The user's other sessions, for its agent to list, read, send to and start.
        this.toolState.peers = appPeers(engine.peerHost(), this, () => engine.farPeers());
        // Tasks its agent comes across, as cards the user starts or dismisses. Not a side chat's: it's a question beside
        // its session, closed with its tab, and has no row to count them on.
        if (!this.side) this.toolState.suggest = { suggest: (s, id) => this.suggestTask(s, id) };
        // One whose CLI session is a copy of its parent's has the parent's tools, or none of the copied conversation is
        // read from the prompt cache: this one is there, and says no.
        else if (this.side.fork) {
            const refuse: SuggestHost = { suggest: () => ({ error: "Tasks can't be suggested from a side chat. Mention the problem in your answer instead." }) };
            Object.defineProperty(this.toolState, "suggest", { get: () => (this.onCopy ? refuse : undefined) });
        }
        this.toolState.notes = engine.notesHost(this);
        this.checker = new PermissionChecker(() => this.settings(), ws.cwd);
        this.classifier = new AutoClassifier(undefined);
        this.reviewer = ws.settings.reviewModel;
        if (opts.resumed) {
            const digest = session.historyDigest;
            if (digest) resetToolStateTo(this.toolState, digestToolState(digest));
            else resetToolState(this.toolState, session.messages);
        }

        // Its turns from its store: only how many segments there are (their messages aren't read: Session.read).
        let segments = !opts.resumed ? [{ messages: [] }] : stored ? undefined : readSegments(session.path, session);
        this.segment = segments ? segments.length - 1 : session.segments - 1;
        // Its last turn was cut off (the server stopped or died before it could end): the history says so now, as a stop would have.
        // Its turns are built again then (the store has it running).
        const started = this.ui.lastStarted ? this.ui.turns.get(this.ui.lastStarted) : undefined;
        // Its messages only where a turn of this segment started and never ended (cutOffPrompt), and none was prompted
        // after it (a digest's tail starts at its last prompt): otherwise there's nothing to look at, and they're not read.
        const open = started && started.seg === this.segment && started.end === undefined && started.status === undefined;
        const digest = session.historyDigest;
        const since = opts.resumed && open && !(digest && started.index < digest.from) ? session.messagesFrom(started.index) : undefined;
        if (since && cutOffPrompt(this.ui, this.segment, since.messages, session.notices, since.at) !== undefined) {
            session.push({ role: "user", content: [{ type: "text", text: INTERRUPTED }], meta: { kind: "interrupt" } });
            if (stored) store!.close();
            stored = undefined;
            this.ui.full();
        }
        // Its latest turns from the store, built: what a window is sent, and what the session goes on from. One that
        // can't be read (cut short, damaged: TurnStore.get) is let go of, and the session built from its logs instead.
        let latest: Turn[] | undefined;
        if (stored) {
            try {
                latest = stored.heads.slice(-KEEP_BUILT).map(({ at, len }) => store!.get<Turn>(at, len));
            } catch {
                store!.close();
                stored = undefined;
                this.ui.full();
            }
        }
        if (stored) {
            this.store = store;
            this.ids = Math.max(this.ids, stored.ids);
            const turns = stored.heads.map((x) => this.storedTurn(x));
            const agents = stored.agents.map((x) => this.storedAgent(x));
            this.view = { state: this.initialState(), turns, agents };
            // Its earlier turns are read from the store as they're asked for (readStored).
            if (stored.earlier) {
                this.unread = stored.earlier;
                this.storedFirst = stored.first;
            }
            // The latest, built: what a window is sent, and what the session goes on from. (Sub-agents, when they change.)
            turns.slice(-KEEP_BUILT).forEach((t, i) => Object.assign(t, latest![i]));
            // The rest are heads already.
            this.trimmedTo = Math.max(0, turns.length - KEEP_BUILT);
            // Its messages, where its checkpoint had them (no digest there): not kept while nothing runs (storeOlderSoon).
            // Not under a rewind already shown: that's checked against the message it showed.
            setTimeout(() => {
                if (!this.abort && !this.closed && !this.rewindShown) this.session.letGoOfMessages();
            }, 0);
        } else {
            const segs = opts.resumed ? (segments ?? readSegments(session.path)) : [];
            // Compacted (and no compaction kept a prompt across: each segment's turns are its own): its last segment's
            // turns built now, sent first, and the earlier ones after, a segment at a time (buildEarlier). Built all at
            // once, a 100,000-item session's first open parsed and built every message before it answered (566 ms).
            const tailFirst = turnBuilding.tailFirst && segs.length > 1 && !segs.some((x) => x.kept) && !session.lastCompactKept;
            const turns = !opts.resumed ? [] : tailAt !== undefined
                ? replay({ segments: segs, current: session.messages, currentNotices: session.notices, ui: this.ui, meta: (c) => this.toolMeta(c), newId: () => this.newId(), range: { start: tailAt } })
                : tailFirst
                ? replay({ segments: [segs[segs.length - 1]!], current: session.messages, currentNotices: session.notices, ui: this.ui, meta: (c) => this.toolMeta(c), newId: () => this.newId(), from: { segment: segs.length - 1, marked: true } })
                : replay({ segments: segs, current: session.messages, currentNotices: session.notices, ui: this.ui, meta: (c) => this.toolMeta(c), newId: () => this.newId() });
            this.view = { state: this.initialState(), turns, agents: agentsFromTurns(turns, session.model, this.ui.agents) };
            if (opts.resumed && tailAt !== undefined) {
                // At least a turn for each prompt before these.
                this.earlierAtLeast = promptsBefore(session.messages, tailAt);
                // Named after its first prompt meanwhile, not the first of these.
                this.storedFirst = firstPromptIn(session.messages);
                this.earlierBuilt = this.buildHead(segs, tailAt);
            } else if (tailFirst) {
                // At least each later segment's compaction (a turn of its own) comes before these.
                this.earlierAtLeast = segs.length - 1;
                this.storedFirst = segs.slice(0, -1).map((x) => firstPromptIn(x.messages)).find((x) => x !== undefined);
                this.earlierBuilt = this.buildEarlier(segs);
            }
            // After the window is sent them, a slice at a time: put in the store before, they held its first open back
            // (220 ms of a 30,000-item session's).
            else if (opts.resumed && turns.length > KEEP_BUILT) this.storeOlderSoon(TurnStore.of(session.path, session.meta.id, [session.path, uiLogFile(session.path, session.meta.id)]));
        }
        // Messages that were waiting when the server stopped: back in the queue, held until the user sends them (those
        // held for an account, until one is picked: #410).
        if (opts.resumed) {
            this.queued = loadQueue(session.path, session.meta.id).map((q) => ({ ...q, id: ++this.queueSeq, held: true }));
            if (this.queued.length) Object.assign(this.view.state, this.queueState());
        }
        this.goal = new GoalController({
            session,
            tokens: () => sessionTokens(session),
            canJudge: () => this.helperAnswers(),
            judge: (system, prompt, signal) => this.complete(system, prompt, signal),
            backgroundRunning: () => backgroundWork(this.agent?.delegatedTasks, this.toolState.shells),
            idle: () => !this.busy && !this.nextQueued() && !this.switching && !this.committing && !this.closed,
            notice: (text, level) => {
                this.session.recordNotice(level, text);
                this.notice(text, level);
            },
            changed: () => this.goalChanged(),
            alert: (kind, text) => this.engine.notify(this, kind, text.replace(/^[◎✓✗] /, "").split("\n")[0]!),
            startTurn: (prompt, display) => void this.startTurn(prompt, { display, kind: "command", goal: true }).catch((e) => this.notice(redact((e as Error).message), "error")),
        });
        // A reopened session's goal waits, paused, for the user's next message (or /goal resume).
        if (opts.resumed) this.goal.restore(session.goal);
        this.view.state.goal = this.goal.view();
        this.goalLive = true;
        // The model's found on PATH, and what waits for this (a first turn, saved schedules) works with what's on it.
        this.ready = this.track(pathSettling ? pathSettling.then(() => (this.closed ? undefined : this.initModel())) : this.initModel());
        // Its folder is gone: it's only read.
        if (ws.absent) return;
        // Saved schedules come back once there's a model to run them with.
        void this.ready.then(() => !this.closed && this.schedules.restore(), () => undefined);
        const warn = (msg: string, level: "info" | "warn" = "warn") => this.notice(msg, level);
        const services = sessionHookServices({ session: () => this.session, warn, complete: (s, p, sig) => this.complete(s, p, sig), mcpTools: () => this.ws.mcp.tools() });
        // The plugins' own wait for the model: on Claude Code, it runs them itself.
        const source = opts.resumed ? "resume" : "startup";
        void sessionStartHooks(withoutPluginHooks(this.settings()), session, source, this.toolState.cwd, warn, services);
        void this.ready.then(() => {
            if (this.closed || loadsPluginsNatively(this.agent?.model.provider)) return;
            const plugins = onlyPluginHooks(this.settings());
            if (!plugins.hooks?.SessionStart?.length && !plugins.hooks?.InstructionsLoaded?.length) return;
            // The first prompt waits for these too.
            const before = session.hooksStarting;
            void sessionStartHooks(plugins, session, source, this.toolState.cwd, warn, services);
            if (before) session.hooksStarting = Promise.all([before, session.hooksStarting]).then(() => {});
        }, () => undefined);
    }

    get id(): string {
        return this.session.meta.id;
    }

    get status(): SessionState["status"] {
        return this.view.state.status;
    }

    /** What it waits for the user to answer. */
    get asks(): Interaction[] {
        return this.view.state.interactions;
    }

    /** How far its parent was as a side chat's copy of it was made (parentNote). */
    private copiedAt?: string;

    /**
     * What goes beside a question to a side chat whose CLI session is a copy of its parent's (made with this question, or
     * before): what the parent is doing, which the copy can't see. Nothing to a model of another provider: that one has the conversation as it was.
     */
    private parentNote(copying: boolean): string | undefined {
        const fork = this.side?.fork;
        const parent = fork && this.engine.runtimes.get(this.side!.of);
        if (!parent) return undefined;
        const first = copying || !this.session.messageCount;
        if (!this.onCopy) return first ? sideChatReminder(this.side!.context) : undefined;
        const at = parent.reached;
        if (first) this.copiedAt = at;
        return first ? forkReminder(parent.doingNow, baseCli(fork.provider)) : sinceReminder(parent.doingNow, this.copiedAt !== at);
    }

    /** The copy is gone with its CLI's process: the parent's conversation as it is now, for a new one. False: it can't be copied now. */
    private copyAgain(): boolean {
        const parent = this.side && this.engine.runtimes.get(this.side.of);
        if (!parent) return false;
        const { context, fork } = this.engine.sideChatOrigin(parent);
        const same = fork !== undefined && fork.provider === this.side!.fork?.provider;
        this.side = { ...this.side!, context, ...(same ? { fork } : {}) };
        // Written out otherwise, as far as it is now.
        this.copiedAt = parent.reached;
        return same;
    }

    /** How far the session is: the same as long as nothing was added to it. */
    private get reached(): string {
        const last = this.view.turns.at(-1);
        return `${last?.id}:${last?.blocks.length}:${last?.status}`;
    }

    /** A side chat on the CLI its parent's session is copied for (SideChatOrigin.fork). */
    private get onCopy(): boolean {
        return this.side?.fork !== undefined && this.model?.provider === this.side.fork.provider;
    }

    /** What it's doing, for its side chat: its state, its open calls and its background work, as its window shows them. */
    get doingNow(): ParentNow {
        const { interactions, backgroundTasks } = this.view.state;
        // Messages steered in start turns of their own here: a call that began before one is in the turn before (drainedTurn).
        const turns = this.view.turns;
        let from = turns.length - 1;
        while (from > 0 && turns[from]!.prompt?.steered) from--;
        const blocks = this.busy ? turns.slice(Math.max(0, from)).flatMap((t) => t.blocks) : [];
        // Not every card holds up a turn: a sign-in's left up, a question it goes on beside.
        // (A call that waits on that same card does.)
        const awaiting = blocks.some((b) => b.t === "tool" && b.status === "awaiting");
        const holds = (i: Interaction) => !(i.kind === "question" && i.nonblocking) && (awaiting || !this.signIns.kept(i.id));
        return {
            state: !this.busy ? "idle" : interactions.some(holds) ? "waiting" : "working",
            calls: blocks.flatMap((b) => (b.t === "tool" && b.status === "running" ? [b.title] : [])),
            asks: interactions.map(askedFor),
            background: (backgroundTasks ?? []).filter((t) => t.status === "running").map((t) => `${t.kind === "agent" ? "sub-agent" : t.kind === "other" ? "task" : t.kind}: ${t.label}`),
        };
    }

    get waitingKind(): Interaction["kind"] | undefined {
        return this.status === "waiting" ? this.view.state.interactions[0]?.kind : undefined;
    }

    get sidebarTurnStartedAt(): number | undefined {
        // Between a goal's turns it's working too: since the check (or wait) began.
        if (!this.busy) return this.goalShowsRunning ? this.view.state.activity?.since : undefined;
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

    /** The first prompt, for sessions without a title. */
    firstPrompt(): string | undefined {
        // Its first turns not read from its store (yet, or ever: its index couldn't be read): the store says.
        if (this.storedFirst !== undefined) return this.storedFirst;
        const text = this.view.turns.find((t) => t.prompt)?.prompt?.text;
        return text === undefined ? undefined : reviewGist(text);
    }

    private newId(): string {
        return `b${(++this.ids).toString(36)}`;
    }

    // -----------------------------------------------------------------------
    // The turn store (turn-store.ts): a long session's turns beyond its latest are there, each kept here as its head
    // (blocks: none), and built again when asked for.

    /**
     * Its turns beyond the latest (as they were just built: all of them) put in `store` and let go of here, a slice of
     * turnStoring.sliceMs at a time from the next task on, so what's built now is sent first and nothing else waits for it. Until
     * each is, it's here built, as it was. (Meanwhile trimBuilt left them be: it let go of them all at once as a new
     * turn came, the model's notice as a Claude Code session of 100,000 items opened, and held the server 1.1 s.)
     */
    /** A turn of its store couldn't be read (TurnStore.get): it's built from its logs next time it's opened. */
    get storeDamaged(): boolean {
        return Boolean(this.store?.damaged);
    }

    /** A turn as its store's index has it: its head, its blocks in the store. */
    private storedTurn({ head, at, len }: StoredTurn): Turn {
        const t = { ...head, blocks: [] } as Turn;
        this.storedAt.set(t, { at, len });
        return t;
    }

    private storedAgent({ head, at, len, i }: StoredAgent): AgentRun {
        const a = { ...head, blocks: [] } as AgentRun;
        if (at !== undefined && len !== undefined) {
            this.agentAt.set(a, { at, len });
            this.agentHeads.add(a);
        }
        if (i !== undefined) this.agentPlace.set(a, i);
        return a;
    }

    /**
     * Up to `count` more of the turns before those here that an open from the store didn't read (unread), put before
     * them, and their sub-agents among the others in the order the store has them. Thrown when the store's index
     * can't be read: those turns aren't here then (the session is built from its logs next time it's opened).
     */
    private readStored(count = Infinity) {
        const unread = this.unread;
        if (!unread || count <= 0) return;
        let got: ReturnType<TurnStore["readEarlier"]>;
        try {
            got = this.store!.readEarlier(count);
        } catch {
            this.unread = undefined;
            throw new RpcError("Couldn't load earlier turns.", "damaged");
        }
        const turns = got.heads.map((x) => this.storedTurn(x));
        this.view.turns.splice(0, 0, ...turns);
        // What trimBuilt has looked at is as many places on.
        this.trimmedTo += turns.length;
        const earlier = got.agents.map((x) => this.storedAgent(x));
        if (earlier.length) {
            // Merged by their places in the store; those since (none) after them all.
            const merged: AgentRun[] = [];
            let j = 0;
            for (const a of this.view.agents) {
                const place = this.agentPlace.get(a);
                while (j < earlier.length && (place === undefined || this.agentPlace.get(earlier[j]!)! < place)) merged.push(earlier[j++]!);
                merged.push(a);
            }
            while (j < earlier.length) merged.push(earlier[j++]!);
            this.view.agents.splice(0, this.view.agents.length, ...merged);
        }
        unread.turns -= turns.length;
        unread.agents -= earlier.length;
        unread.failed -= earlier.filter((a) => a.status === "failed").length;
        if (!this.store!.partial) {
            this.unread = undefined;
            this.storedFirst = undefined;
            this.agentPlace = new WeakMap();
        }
        // Fewer were here than the latest (turns gone since it opened): those among them now are built.
        this.buildLatest();
    }

    private storeOlderSoon(store: TurnStore) {
        // Another one before it (a rewind's turns put in afresh): its file let go of.
        if (this.store && this.store !== store) this.store.close();
        this.store = store;
        this.storing = true;
        const run = ++this.storingRun;
        store.clear();
        this.storedAt = new WeakMap();
        this.agentAt = new WeakMap();
        this.agentHeads = new WeakSet();
        this.built.clear();
        this.trimmedTo = 0;
        setTimeout(async () => {
            let since = performance.now();
            // Let go of meanwhile (closed), or put in a store again (a rewind): it's done, or for whoever did that.
            const gone = () => this.closed || this.store !== store || this.storingRun !== run;
            const pause = async () => {
                if (performance.now() - since <= turnStoring.sliceMs) return;
                await nextSlice();
                since = performance.now();
            };
            let turns = this.view.turns;
            for (let i = 0; ; i++) {
                if (gone()) return;
                const all = this.view.turns;
                // Other turns (a rewind's): from the first again (those let go of already are passed over).
                if (all !== turns) {
                    turns = all;
                    i = 0;
                }
                if (i >= all.length - KEEP_BUILT) {
                    this.trimmedTo = Math.max(0, i);
                    break;
                }
                const t = all[i]!;
                if (!this.built.has(t) && !(!t.blocks.length && this.storedAt.has(t))) this.letGo(t);
                await pause();
            }
            // The sub-agents of all but the latest turns, as trimBuilt lets go of them.
            for (let i = 0; i < this.view.agents.length; i++) {
                if (gone()) return;
                const a = this.view.agents[i]!;
                if (!this.agentKept(a)) this.letGoAgent(a);
                await pause();
            }
            this.storing = false;
            this.trimBuilt();
            // Its steps were to build them: they're built (and stored) now.
            this.ui.lighten();
            // As are its messages, read whole to build them: not kept while nothing runs (read again when they're
            // asked for, 9 ms for 30,000 items). Kept, they were 2.9 MB of a 30,000-item Claude Code session's heap.
            if (!this.abort && !this.rewindShown) this.session.letGoOfMessages();
        }, 0);
    }

    /** Kept here as its head only: its blocks are in the store. */
    private headOnly(t: Turn): boolean {
        return this.storedAt.has(t) && !t.blocks.length && !this.built.has(t) && !this.latest(t);
    }

    /** The latest turns built: one that was kept as its head comes among them when turns after it go. */
    private buildLatest() {
        const all = this.view.turns;
        for (let i = Math.max(0, all.length - KEEP_BUILT); i < all.length; i++) {
            const t = all[i]!;
            const where = this.storedAt.get(t);
            if (where && !t.blocks.length && !this.built.has(t)) Object.assign(t, this.store!.get(where.at, where.len));
        }
    }

    /** Among the latest turns, which are always built. */
    private latest(t: Turn): boolean {
        const all = this.view.turns;
        for (let i = all.length - 1; i >= Math.max(0, all.length - KEEP_BUILT); i--) if (all[i] === t) return true;
        return false;
    }

    /** The turn whole: as it's here, or (kept as its head) as the store has it, without keeping it built. */
    private whole(t: Turn): Turn {
        if (!this.store || !this.headOnly(t)) return t;
        const where = this.storedAt.get(t)!;
        return this.store.get(where.at, where.len);
    }

    /** A sub-agent whole: as it's here, or (kept as its head) as the store has it. */
    private agentFull(a: AgentRun): AgentRun {
        if (!this.store || !this.agentHeads.has(a)) return a;
        const where = this.agentAt.get(a)!;
        return this.store.get<AgentRun>(where.at, where.len);
    }

    /** Built here again, to be changed. */
    private buildAgent(a: AgentRun) {
        if (!this.store || !this.agentHeads.has(a)) return;
        const where = this.agentAt.get(a)!;
        Object.assign(a, this.store.get<AgentRun>(where.at, where.len));
        this.agentHeads.delete(a);
    }

    /** Put in the store (when changed) and kept here as its head. */
    private letGoAgent(a: AgentRun) {
        if (this.agentHeads.has(a)) return;
        this.putAgent(a);
        a.blocks = [];
        delete a.prompt;
        delete a.report;
        this.agentHeads.add(a);
    }

    private putAgent(a: AgentRun) {
        if (this.agentHeads.has(a) || (this.agentAt.has(a) && !this.agentChanged.has(a))) return;
        this.agentAt.set(a, this.store!.put(this.kept(a)));
        this.agentChanged.delete(a);
    }

    /** A copy of the turn whole, to send. */
    /** `fold`: a finished turn with its work folded (foldWork), for a window that folds it. */
    private sent(t: Turn, fold = false): Turn {
        const w = this.whole(t);
        const c = w === t ? structuredClone(t) : w;
        slimEdits(c.blocks);
        if (c.status !== "running") {
            omitThinking(c.blocks);
            if (fold && foldWork(c.blocks)) c.folded = true;
        }
        return c;
    }

    /** A turn whole, and its sub-agents (session.turn: one sent folded). */
    turnWhole(turnId: string): { turn: Turn; agents: AgentRun[] } | null {
        this.flush();
        const t = findTurn(this.view, turnId);
        if (!t) return null;
        return { turn: this.sent(t), agents: this.view.agents.filter((a) => a.turnId === turnId).map((a) => sentAgent(this.agentFull(a))) };
    }

    /** A block of a turn whole (session.block: one sent without its thinking's text). */
    blockWhole(turnId: string, blockId: string): Block | null {
        this.flush();
        const t = findTurn(this.view, turnId);
        const b = t ? findBlock(this.whole(t), blockId) : undefined;
        return b ? structuredClone(b) : null;
    }

    /** Built here again, to be changed (its blocks from the store); kept built a while (the most recent EXTRA_BUILT). */
    private build(t: Turn) {
        if (!this.store) return;
        if (this.headOnly(t)) {
            const where = this.storedAt.get(t)!;
            Object.assign(t, this.store.get(where.at, where.len));
        }
        if (this.latest(t)) return;
        this.built.delete(t);
        this.built.add(t);
        this.trimBuilt();
    }

    /** No more built than the latest KEEP_BUILT and the most recent EXTRA_BUILT asked for: the rest put in the store (when changed) and let go of. */
    private trimBuilt() {
        // Being put there a slice at a time (storeOlderSoon): left to it.
        if (!this.store || this.storing) return;
        const all = this.view.turns;
        // Only those that left the latest since the last time: the rest were looked at then (every turn of a long
        // session looked at again for each new one).
        for (let i = Math.min(this.trimmedTo, Math.max(0, all.length - KEEP_BUILT)); i < all.length - KEEP_BUILT; i++) {
            const t = all[i]!;
            if (this.built.has(t) || (!t.blocks.length && this.storedAt.has(t))) continue;
            this.letGo(t);
        }
        this.trimmedTo = Math.max(0, all.length - KEEP_BUILT);
        for (const t of this.built) {
            if (this.built.size <= EXTRA_BUILT) break;
            if (this.latest(t)) this.built.delete(t);
            else this.letGo(t);
        }
        // Sub-agents: those of the latest turns, and any still working, kept whole.
        const recent = new Set<string>();
        for (let i = Math.max(0, all.length - KEEP_BUILT); i < all.length; i++) recent.add(all[i]!.id);
        for (const a of this.view.agents) if (!recent.has(a.turnId) && a.status !== "running" && a.status !== "waiting") this.letGoAgent(a);
    }

    /** Kept whole by trimBuilt: of one of the latest turns, or still working. */
    private agentKept(a: AgentRun): boolean {
        if (a.status === "running" || a.status === "waiting") return true;
        const all = this.view.turns;
        for (let i = all.length - 1; i >= Math.max(0, all.length - KEEP_BUILT); i--) if (all[i]!.id === a.turnId) return true;
        return false;
    }

    /** As it's kept: without what was only shown (liveOnly), as it would be built again. */
    private kept<T extends Turn | AgentRun>(x: T): T {
        return this.liveOnly.size && x.blocks.some((b) => this.liveOnly.has(b.id)) ? { ...x, blocks: x.blocks.filter((b) => !this.liveOnly.has(b.id)) } : x;
    }

    /** Turns let go of with nothing kept of them (only what was shown: a notice as the session opened). */
    private shownOnly = new WeakSet<Turn>();

    private letGo(t: Turn) {
        if (this.changed.has(t) || !this.storedAt.has(t)) {
            const kept = this.kept(t);
            // Only what was shown, not kept (a notice as the session opened): not in its index either (saveTurns).
            if (!kept.blocks.length && !t.prompt && !t.archived && !t.imported) this.shownOnly.add(t);
            else this.shownOnly.delete(t);
            this.storedAt.set(t, this.store!.put(kept));
            this.changed.delete(t);
        }
        t.blocks = [];
        this.built.delete(t);
    }

    /** What's changed put in the store, and its index written with the logs as they are now: as the session is let go of. */
    private async saveTurns(logs?: ReturnType<TurnStore["stamps"]>) {
        // Not all of them here yet (buildEarlier): none stored, and it's built from its logs next time.
        if (this.earlierBuilt) return;
        if (!this.store) {
            if (this.view.turns.length <= KEEP_BUILT) return;
            this.store = TurnStore.of(this.session.path, this.id, [this.session.path, this.ui.path]);
            this.store.clear();
        }
        try {
            const collect = () => {
                const heads: StoredTurn[] = [];
                for (const t of this.view.turns) {
                    // Let go of holding only what was shown: left out, as it is while it's built (below).
                    if (this.headOnly(t) && this.shownOnly.has(t)) continue;
                    if (!this.headOnly(t)) {
                        const kept = this.kept(t);
                        // A turn that held only what was shown (a notice as the session opened): not built again either.
                        if (!kept.blocks.length && !t.prompt && !t.archived && !t.imported) continue;
                        if (this.changed.has(t) || !this.storedAt.has(t)) {
                            this.storedAt.set(t, this.store!.put(kept));
                            this.changed.delete(t);
                        }
                    }
                    heads.push({ head: headOf(t), ...this.storedAt.get(t)! });
                }
                const agents = this.view.agents.map((a) => {
                    this.putAgent(a);
                    return { head: agentHeadOf(a), ...this.agentAt.get(a)! };
                });
                return { heads, agents };
            };
            let { heads, agents } = collect();
            // Its earlier turns not read from the store (an open reads its last): with nothing changed, its index says
            // it all already; else they're read, to be written with the rest.
            if (this.unread) {
                if (this.store.unchanged(heads.length + this.unread.turns, agents.length + this.unread.agents, this.ids, logs)) return;
                this.readStored();
                ({ heads, agents } = collect());
            }
            // Mostly versions since replaced: without them.
            const moved = await this.store.compact([...heads, ...agents]);
            if (moved) for (const x of [...heads, ...agents]) x.at = moved.get(x.at)!;
            await this.store.writeIndex(heads, agents, this.ids, this.ui.lightState(), logs, this.firstPrompt()?.slice(0, FIRST_KEPT));
        } catch {
            // Not kept: it's built from the logs next time, as before there was a store.
            this.store.forget();
        } finally {
            this.store.close();
        }
    }

    settings(): Settings {
        const s = this.ws.settings;
        return this.effort ? { ...s, effort: this.effort } : s;
    }

    bypassAllowed(): boolean {
        return this.engine.bypassAllowed(this.ws.cwd);
    }

    /** The model has heard from this session: a switch now is news to it. Before, it's where the session starts. */
    private get conversationStarted(): boolean {
        return this.session.messageCount > 0 || Boolean(this.agent?.busy) || (this.agent?.delegatedTasks ?? []).some((t) => t.status === "running");
    }

    private initialState(): SessionState {
        // Where the session's latest work is: read once the view is up, after the worktrees its old calls made (backfillMade).
        if (!this.ws.absent) queueMicrotask(() => void this.backfillMade().finally(() => (void this.claimMade(), this.updateWorkedIn())));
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
            ...(this.workingIn ? { workingIn: this.workingIn } : {}),
            mode: this.mode,
            accounts: { "claude-code": this.session.accountId("claude-code"), codex: this.session.accountId("codex") },
            bypassAllowed: this.bypassAllowed(),
            effort: this.settings().effort,
            fastMode: this.fastModeEnabled(),
            status: "idle",
            busy: false,
            contextTokens: this.lastContext(),
            cost: this.session.cost,
            costUnknown: this.session.costUnknown,
            ...this.tokenTotals(),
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
            plan: this.planRef(this.latestPlan()),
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
        const asking = [...this.pending.keys()].some((id) => !this.signIns.kept(id));
        return !this.closed && (!this.busy || this.idleCompacting) && !asking && !this.switching && !this.committing && !this.queued.length && !this.goal.pending() && Boolean(this.agent) && !this.needsAccount();
    }

    private runScheduled(prompt: string, job: ScheduledJob, label: string): Promise<unknown> {
        const start = () => {
            this.scheduledLabel = label;
            this.scheduledResume = job.kind === "resume";
            // Codex stopped its goal at the limit: the resume makes it active again, for Codex to go on with.
            return this.dispatch(job.kind === "resume" && limitedCodexGoal(this.nativeGoal) ? "/goal resume" : prompt);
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
        if (this.closed || this.busy || this.nextQueued()) return;
        // Messages held back since the restart don't hold it up: they wait for the user, as they would have.
        const model = Boolean(this.agent) && !this.needsAccount();
        const ready = model && !this.pending.size && !this.switching && !this.committing && !this.goal.pending();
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
    private waits(q: Queued): string | undefined {
        const provider = this.agent?.model.provider ?? this.model?.provider ?? "";
        const who = getProvider(provider)?.name ?? this.model?.name ?? "This model";
        // An agent CLI that takes nothing mid-turn: every message waits for the turn's end.
        if (!steersMidTurn(provider)) return `${who} can't take messages in a running turn: this runs once it ends.`;
        return waitsFor(q, this.steerKinds(), who);
    }

    /** Claude Code or Codex: an agent backend runs this session's turns. */
    private backendModel(): boolean {
        return getProvider(this.model?.provider ?? "")?.kind === "agent";
    }

    /**
     * How full the context was, by how many messages the session had when it was measured (each reply's usage). A
     * compaction makes those counts mean other messages: they're forgotten then.
     */
    private contextAt = new Map<number, number>();

    /**
     * How full the context is after a rewind to the messages there are now: as measured when the session last had
     * that many (the reply before the prompt rewound to), else as the agent estimates its next request. Not 0, which
     * read as an empty context with turns still showing until the next reply.
     */
    private contextRewound(): number {
        const count = this.session.messageCount;
        for (const at of [...this.contextAt.keys()]) if (at > count) this.contextAt.delete(at);
        const s = this.ui.state;
        return this.contextAt.get(count) ?? (s.messages === count && s.contextTokens ? s.contextTokens : undefined) ?? this.agent?.estimatedContext() ?? 0;
    }

    /** How full the context was when the session was left, if nothing has happened to it since (in a terminal, say) but a note written after its last turn. */
    private lastContext(): number {
        const s = this.ui.state;
        if (s.contextTokens === undefined || s.messages === undefined) return 0;
        for (let i = this.session.messageCount - 1; i >= s.messages; i--) {
            const m = this.session.messageAt(i);
            if (m?.role !== "user" || !m.meta?.ended) return 0;
        }
        return s.messages <= this.session.messageCount ? s.contextTokens : 0;
    }

    /** The log's note of the mode, effort and context, for opening the session again. Not before the session is on disk: a new one may never be. */
    private recordState(opts: { force?: boolean } = {}) {
        if (!opts.force && !existsSync(this.session.path)) return;
        const s = this.ui.state;
        const state = { mode: this.mode, effort: this.effort, contextTokens: this.view.state.contextTokens, messages: this.session.messageCount, at: promptPlace(this.segment, this.session) };
        if (s.mode === state.mode && s.effort === state.effort && s.contextTokens === state.contextTokens && s.messages === state.messages && s.at === state.at) return;
        this.ui.write({ t: "state", ...state });
    }

    // What the log keeps of turns Claude Code or Codex answered, as they're
    // shown: each step and each sub-agent's, written when it's new or has
    // changed (at most once a flush), so a turn cut off part way keeps what
    // it did. What's still being written (text streaming in, a call's input)
    // waits until it's done, or the turn or session ends.

    /** Which prompt the running turn's record is of, once it's in the history: one sent at its place later isn't taken for it. */
    private notePrompt() {
        const t = this.uiTurn;
        const m = t && !t.prompt ? this.session.messageAt(t.index) : undefined;
        if (!t || m?.role !== "user") return;
        t.prompt = promptKey(m);
        this.ui.write({ t: "turn", ...t });
    }

    /** A view change to note for the log, if it's of such a turn or sub-agent. */
    private noteStep(o: SessionOp) {
        const mark = (dirty: Map<string, Set<string>>, key: string, id: string) => {
            let ids = dirty.get(key);
            if (!ids) dirty.set(key, (ids = new Set()));
            ids.add(id);
        };
        const ofBackend = (agentId: string) => {
            const a = this.view.agents.find((x) => x.id === agentId);
            return Boolean(a && this.backendTurns.has(a.turnId));
        };
        switch (o.op) {
            // (A block inside another, a sub-agent's call in its row, changes that one.)
            case "block":
                if (this.backendTurns.has(o.turnId)) mark(this.stepsDirty, o.turnId, o.parent ?? o.block.id);
                break;
            case "block.patch":
                if (this.backendTurns.has(o.turnId)) mark(this.stepsDirty, o.turnId, o.parent ?? o.blockId);
                break;
            case "block.remove":
            case "append":
                if (this.backendTurns.has(o.turnId)) mark(this.stepsDirty, o.turnId, o.blockId);
                break;
            case "agent":
                if (!this.backendTurns.has(o.agent.turnId)) break;
                mark(this.agentsDirty, o.agent.id, "");
                for (const b of o.agent.blocks) mark(this.agentsDirty, o.agent.id, b.id);
                break;
            case "agent.patch":
                if (ofBackend(o.id)) mark(this.agentsDirty, o.id, "");
                break;
            case "agent.block":
                if (ofBackend(o.id)) mark(this.agentsDirty, o.id, o.block.id);
                break;
            case "agent.block.patch":
            case "agent.append":
                if (ofBackend(o.id)) mark(this.agentsDirty, o.id, o.blockId);
                break;
        }
    }

    /** What changed since into the log; `all`: what's still being written too (the turn or the session is ending). */
    private syncSteps(all = false) {
        for (const turnId of [...this.stepsDirty.keys()]) this.syncTurn(turnId, all);
        for (const id of [...this.agentsDirty.keys()]) this.syncAgent(id, all);
    }

    /** Where a backend's turn's steps go in the log; none until its prompt is in the history. */
    private stepsPlace(turnId: string, turn: Turn): { seg: number; index: number; prompt: string } | undefined {
        const known = this.stepsAt.get(turnId);
        if (known) return known;
        const seg = this.backendTurns.get(turnId);
        // Where its prompt went, a wake's too (it has no index: it isn't one to rewind to).
        const index = turn.pos?.index;
        // Its prompt, unless the history was compacted since (it's out of reach of rewind then).
        const prompt = seg === this.segment && index !== undefined ? this.session.messageAt(index) : undefined;
        if (seg === undefined || index === undefined || prompt?.role !== "user" || !isPrompt(prompt)) return undefined;
        const at = { seg, index, prompt: promptKey(prompt) };
        this.stepsAt.set(turnId, at);
        return at;
    }

    /**
     * A block taken out of a turn is dropped from its logged steps too, whether or not they're still being kept (a steer
     * that came after it, or the turn's end, lets them go: syncTurn then writes nothing of it).
     */
    private dropStep(turnId: string, blockId: string) {
        const turn = findTurn(this.view, turnId);
        const place = turn && this.backendTurns.has(turnId) ? this.stepsPlace(turnId, turn) : undefined;
        if (place) this.ui.write({ t: "step", ...place, drop: blockId });
    }

    /** When each tool call still under way was last written to the UI log (syncTurn). */
    private liveStepAt = new Map<string, number>();

    private syncTurn(turnId: string, all = false) {
        const ids = this.stepsDirty.get(turnId);
        if (!ids) return;
        const turn = findTurn(this.view, turnId);
        // Gone (rebuilt after a rewind): nothing of it to write.
        if (!turn) return void this.stepsDirty.delete(turnId);
        const at = this.stepsPlace(turnId, turn);
        if (!at) {
            if (all) this.stepsDirty.delete(turnId);
            return;
        }
        let logged = this.stepsLogged.get(turnId);
        if (!logged) this.stepsLogged.set(turnId, (logged = new Map()));
        for (const id of [...ids]) {
            // From the end: what changed is nearly always the newest, and a long turn has thousands of steps.
            const i = turn.blocks.findLastIndex((b) => b.id === id);
            const b = turn.blocks[i];
            if (b && !all && (b.id === this.openText || b.id === this.openThinking || (b.t === "tool" && b.status === "streaming"))) continue;
            // Under way: each flush's progress would be serialized again (and compared); once logged, again only a while
            // later. It stays to write: its end goes at once.
            const live = b?.t === "tool" && (b.status === "queued" || b.status === "running" || b.status === "awaiting");
            const wrote = this.liveStepAt.get(id);
            if (live && !all && wrote !== undefined && Date.now() - wrote < LIVE_STEP_MS) continue;
            if (live) this.liveStepAt.set(id, Date.now());
            else this.liveStepAt.delete(id);
            ids.delete(id);
            if (!b) {
                if (logged.delete(id)) this.ui.write({ t: "step", ...at, drop: id });
                continue;
            }
            const step = shownStep(b);
            const json = step && JSON.stringify(step);
            if (!step || logged.get(id) === json) continue;
            logged.set(id, json!);
            let after: string | null = null;
            for (let j = i - 1; j >= 0; j--) {
                if (shownStep(turn.blocks[j]!)) {
                    after = turn.blocks[j]!.id;
                    break;
                }
            }
            this.ui.write({ t: "step", ...at, block: step, after });
        }
        if (!ids.size) this.stepsDirty.delete(turnId);
    }

    private syncAgent(id: string, all = false) {
        const ids = this.agentsDirty.get(id);
        if (!ids) return;
        const a = this.view.agents.find((x) => x.id === id);
        if (!a) {
            this.agentsDirty.delete(id);
            this.agentsLogged.delete(id);
            return;
        }
        let logged = this.agentsLogged.get(id);
        if (!logged) this.agentsLogged.set(id, (logged = { head: new Map(), blocks: new Map() }));
        if (ids.delete("")) {
            const head = agentHead(a);
            const patch: AgentHead = {};
            for (const [k, v] of Object.entries(head)) {
                const json = JSON.stringify(v);
                // Kept to compare against: a long value (its prompt, its report) as a hash of it.
                const seen = json === undefined || json.length <= 256 ? json : `#${json.length}:${Bun.hash(json).toString(36)}`;
                if (seen !== undefined && logged.head.get(k) !== seen) {
                    logged.head.set(k, seen);
                    (patch as Record<string, unknown>)[k] = v;
                }
            }
            // What it no longer has (a report, once it runs again).
            for (const k of [...logged.head.keys()]) {
                if ((head as Record<string, unknown>)[k] !== undefined) continue;
                logged.head.delete(k);
                (patch as Record<string, unknown>)[k] = null;
            }
            if (Object.keys(patch).length) this.ui.write({ t: "agent", id, head: patch });
        }
        // The log keeps its latest AGENT_KEPT steps: an older one changing (a long call ending) isn't written.
        const kept = a.blocks.length - AGENT_KEPT;
        for (const bid of [...ids]) {
            const i = a.blocks.findIndex((b) => b.id === bid);
            const b = a.blocks[i];
            if (b && !all && (this.agentText.get(id) === bid || (b.t === "tool" && b.status === "streaming"))) continue;
            ids.delete(bid);
            if (!b || i < kept) continue;
            const step = agentStep(b);
            const json = JSON.stringify(step);
            if (logged.blocks.get(bid) === json) continue;
            logged.blocks.set(bid, json);
            this.ui.write({ t: "agent", id, block: step, after: a.blocks[i - 1]?.id ?? null });
        }
        // What was written of steps the log no longer keeps needn't be remembered.
        if (logged.blocks.size > AGENT_KEPT) {
            const tail = new Set(a.blocks.slice(-AGENT_KEPT).map((b) => b.id));
            for (const bid of [...logged.blocks.keys()]) if (!tail.has(bid)) logged.blocks.delete(bid);
        }
        if (!ids.size) this.agentsDirty.delete(id);
    }

    /** A backend's turn is over (or is being cut off): all of it into the log, its sub-agents too, as they are now. */
    private syncTurnAll(turnId: string) {
        this.syncTurn(turnId, true);
        for (const a of this.view.agents) if (a.turnId === turnId) this.syncAgent(a.id, true);
    }

    private tokenTotals() {
        let tokensIn = 0;
        let tokensOut = 0;
        for (const { usage } of this.session.usageByModel.values()) {
            tokensIn += usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
            tokensOut += usage.outputTokens;
        }
        return { tokensIn, tokensOut };
    }

    /** SessionState.edits. */
    private edits = 0;
    private filesChanged(): number {
        try {
            return new Set([...(FileHistory.for(this.session)?.originals().map((f) => f.path) ?? []), ...(TurnSnapshots.for(this.session, this.ws.cwd)?.changedPaths() ?? [])]).size;
        } catch {
            return 0;
        }
    }

    // -----------------------------------------------------------------------
    // Sending ops

    /**
     * `last`: only that many turns, the latest (a long session opens with what's on screen; session.turns has the rest);
     * `budget`: and only as many as fit that many bytes, one at least.
     */
    /**
     * What a window that had this session open up to `seq` (from this runtime: `epoch`) missed since, if it's all still
     * here: the ops after it, and where they come to. Undefined when it isn't (too much, a session read in again):
     * it's sent a snapshot then.
     */
    resume(epoch: string, seq: number): SessionResumed | undefined {
        this.flush();
        if (epoch !== this.epoch || !Number.isInteger(seq) || seq < 0 || seq > this.batch) return undefined;
        if (seq === this.batch) return { resumed: true, seq, ops: [] };
        const at = this.sentLately.findIndex((b) => b.seq === seq + 1);
        if (at < 0) return undefined;
        return { resumed: true, seq: this.batch, ops: this.sentLately.slice(at).flatMap((b) => b.ops) };
    }

    snapshot(last?: number, budget?: number | { maximum: number }, fold = false, upTo?: number): SessionSnapshot {
        this.flush();
        // Those up to a turn (forkPreview), or all.
        const all = upTo === undefined ? this.view.turns : this.view.turns.slice(0, upTo + 1);
        let from = last !== undefined && last >= 0 && all.length > last ? all.length - last : 0;
        // No more than fit the budget, back from the latest (what's measured is what's sent: no more than that), one at least.
        const sent: Turn[] = [];
        const limit = typeof budget === "number" ? budget : budget?.maximum;
        let size = 0;
        for (let i = all.length - 1; i >= from; i--) {
            const t = this.sent(all[i]!, fold);
            sent.push(t);
            if (limit === undefined || (i === from && (sent.length === 1 || typeof budget === "number"))) continue;
            size += JSON.stringify(t).length;
            if (size >= limit) {
                // On a phone even one earlier turn can take seconds to transfer.
                // Never split a turn or leave out the latest, however large.
                if (typeof budget === "object" && size > limit && sent.length > 1) sent.pop();
                from = all.length - sent.length;
                break;
            }
        }
        sent.reverse();
        const turns = from ? all.slice(from) : all;
        const unread = this.unread;
        // Up to a turn: only the sub-agents of those turns (a fork has none of the later ones').
        const upToIds = upTo === undefined ? undefined : new Set(all.map((t) => t.id));
        const ofThese = upToIds ? this.view.agents.filter((a) => upToIds.has(a.turnId)) : this.view.agents;
        const { agents, more } = agentsFor(ofThese, turns, !from && !unread, (a) => this.agentFull(a), foldedIds(sent));
        // Those before the latest segment's still being built: at least as many as there are (the window is told how many
        // when it asks for them: session.turns). Those not read from the store yet, and their sub-agents (counted).
        const earlier = from + (this.earlierAtLeast ?? 0) + (unread?.turns ?? 0);
        const agentsMore = unread?.agents ? { count: (more?.count ?? 0) + unread.agents, failed: (more?.failed ?? 0) + unread.failed } : more;
        return { state: structuredClone(this.view.state), turns: sent, agents, seq: this.batch, epoch: this.epoch, ...(earlier ? { earlier } : {}), ...(agentsMore ? { agentsMore } : {}) };
    }

    /**
     * The turns of segments before the last, built after its own (the constructor: tailFirst), a segment a slice, and
     * put before them; then its turns go in the store. Let go of if the session is closed, or its turns built anew (a
     * rewind waits for these first: allTurns), meanwhile.
     */
    private async buildEarlier(segs: Segment[]) {
        const last = segs.length - 1;
        const earlier: Turn[] = [];
        // Built anew meanwhile (other turns): these are no longer theirs.
        const turns = this.view.turns;
        try {
            await turnBuilding.held;
            for (let a = 0; a < last; a++) {
                await nextSlice();
                if (this.closed || this.view.turns !== turns) return;
                // Segment `a`, and the next one's compaction, as building them all would (its own turn: archived when
                // it's not the last segment's; that segment's other turns are built already).
                const next = segs[a + 1]!;
                const built = replay({ segments: [segs[a]!, { summary: next.summary, idle: next.idle, kept: next.kept, messages: [] }], current: [], currentNotices: [], ui: this.ui, meta: (c) => this.toolMeta(c), newId: () => this.newId(), from: { segment: a, marked: a > 0 } });
                const marker = built[built.length - 1];
                if (marker && a + 1 < last && marker.pos?.seg === a + 1 && marker.pos.index === -1) marker.archived = true;
                for (const t of built) earlier.push(t);
            }
            if (this.closed || this.view.turns !== turns) return;
            turns.splice(0, 0, ...earlier);
            const agents = agentsFromTurns(earlier, this.session.model, this.ui.agents);
            const had = new Set(this.view.agents.map((a) => a.id));
            this.view.agents.splice(0, 0, ...agents.filter((a) => !had.has(a.id)));
            this.earlierAtLeast = 0;
            if (turns.length > KEEP_BUILT) this.storeOlderSoon(TurnStore.of(this.session.path, this.id, [this.session.path, this.ui.path]));
        } finally {
            this.earlierBuilt = undefined;
            this.earlierAtLeast = 0;
            // Its turns name it now (those built here, or those a rebuild made meanwhile).
            if (!this.unread) this.storedFirst = undefined;
        }
    }

    /**
     * A one-segment session's turns before its last prompts' (the constructor: tailAt), built after them: its GUI log
     * read whole, a slice at a time (UiLog.readAllSoon), then its turns a part at a time (a prompt's turn starts each),
     * put before the latest; then its turns go in the store. Let go of as buildEarlier's are.
     */
    private async buildHead(segs: Segment[], end: number) {
        const turns = this.view.turns;
        const messages = this.session.messages;
        const notices = this.session.notices;
        try {
            await turnBuilding.held;
            await this.ui.readAllSoon();
            const head: Turn[] = [];
            // Each part's sub-agents with it (a sub-agent's are of the same turn): all at once took 110-126 ms.
            const agents: AgentRun[] = [];
            const starts = promptIndices(messages, end);
            for (let a = 0, k = 0; a < end; ) {
                if (this.closed || this.view.turns !== turns) return;
                // About PART_MESSAGES of them, to the next prompt (or the latest's first).
                while (k < starts.length && starts[k]! <= a + HEAD_PART) k++;
                const b = k < starts.length ? starts[k]! : end;
                const built = replay({ segments: segs, current: messages, currentNotices: notices, ui: this.ui, meta: (c) => this.toolMeta(c), newId: () => this.newId(), range: { start: a, end: b } });
                for (const t of built) head.push(t);
                for (const x of agentsFromTurns(built, this.session.model, this.ui.agents)) agents.push(x);
                a = b;
                await nextSlice();
            }
            if (this.closed || this.view.turns !== turns) return;
            turns.splice(0, 0, ...head);
            const had = new Set(this.view.agents.map((a) => a.id));
            this.view.agents.splice(0, 0, ...agents.filter((a) => !had.has(a.id)));
            if (turns.length > KEEP_BUILT) this.storeOlderSoon(TurnStore.of(this.session.path, this.id, [this.session.path, this.ui.path]));
        } finally {
            this.earlierBuilt = undefined;
            this.earlierAtLeast = 0;
            // Its turns name it now (those built here, or those a rebuild made meanwhile).
            if (!this.unread) this.storedFirst = undefined;
        }
    }

    /**
     * Every turn here (a first open builds its earlier ones after: buildEarlier; one from its store reads them as
     * they're asked for: readStored): what's asked of turns before the latest waits for them.
     */
    async allTurns(): Promise<void> {
        await this.earlierBuilt;
        this.readStored();
    }

    /** Every turn built (buildEarlier): session.turns reads from the store only those it sends (turnsBefore). */
    async turnsBuilt(): Promise<void> {
        await this.earlierBuilt;
    }

    /**
     * As snapshot, waiting for the turns before the latest segment's (buildEarlier) only if what's asked for reaches
     * them: one asking for the last turns that fit 64 KB is answered at once.
     */
    async snapshotSoon(last?: number, budget?: number | { maximum: number }, fold = false): Promise<SessionSnapshot> {
        // More asked for than an open from the store read: as many more read.
        if (this.unread && (last === undefined || last > this.view.turns.length)) this.readStored(last === undefined ? Infinity : last - this.view.turns.length);
        if (this.earlierBuilt) {
            const snap = this.snapshot(last, budget, fold);
            if ((snap.earlier ?? 0) > this.earlierAtLeast) return snap;
            await this.allTurns();
        }
        return this.snapshot(last, budget, fold);
    }

    /**
     * What a fork from the turn `turnId` shows while it's made (session.fork's `soon`): this view's turns up to it, as
     * an open of the fork is sent them, and the state the fork starts with. Undefined when that turn isn't built here.
     */
    forkPreview(turnId: string, o: { id: string; title: string; named: string; createdAt: number }, last?: number, budget?: number, fold = false): SessionSnapshot | undefined {
        const at = this.view.turns.findIndex((t) => t.id === turnId);
        if (at < 0) return undefined;
        const snap = this.snapshot(last, budget, fold, at);
        const s = snap.state;
        const { activity: _a, costUnknown: _c, queuedModes: _m, queuedWhy: _w, goal: _g, ...kept } = s;
        // As a session starts (the constructor): what's its own (spend, work, queue, schedules) empty.
        snap.state = {
            ...kept,
            id: o.id,
            title: o.title,
            createdAt: o.createdAt,
            persisted: true,
            status: "idle",
            busy: false,
            cost: 0,
            costUnknown: false,
            tokensIn: 0,
            tokensOut: 0,
            queued: [],
            queueIds: [],
            queuedAttached: [],
            interactions: [],
            shells: [],
            watches: [],
            backgroundTasks: [],
            schedules: [],
            forkOf: { id: s.id, title: o.named },
        };
        // Its own: nothing it's sent until it's made and opened (the window opens it then, session.open).
        snap.seq = 0;
        snap.epoch = undefined;
        snap.making = true;
        return snap;
    }

    /** Its folder's first snapshot taken ahead of the first prompt (Agent.warmSnapshots), once its agent is there. */
    warmSnapshots() {
        void this.ready.then(() => this.agent?.warmSnapshots(), () => undefined);
    }

    /** Find in the turns before `before` and in its `gap` (those the window hasn't been sent): src/server/find.ts. */
    async find(client: object, query: string, before?: string, also?: readonly string[], gap?: { after: string; before: string }): Promise<SessionFindMatch[]> {
        this.flush();
        // Typing supersedes only this client's earlier request. The index
        // is shared, but two windows can search the same session at once.
        const active = this.finding ??= new WeakMap();
        const asked = (active.get(client) ?? 0) + 1;
        active.set(client, asked);
        const found = await findBefore(this.view.turns, query, {
            before,
            gap,
            also: also?.length ? new Set(also) : undefined,
            whole: (t) => this.whole(t),
            stamped: (t) => (this.headOnly(t) ? `stored@${this.storedAt.get(t)!.at}` : undefined),
            stale: () => asked !== active.get(client) || this.closed,
            cache: this.findCache,
        });
        // Kept for the next query; let go of once Find hasn't been used for a while (a long session's text, all of it).
        clearTimeout(this.findForget);
        this.findForget = setTimeout(() => (this.findCache = new WeakMap()), findKeeping.ms);
        this.findForget.unref?.();
        return found ?? [];
    }

    /**
     * Tests: what opening it set going is done (its earlier turns built, put in its store) and what Find kept is let
     * go of now, not findKeeping.ms after: what it keeps from here is what it keeps while it's open.
     */
    async openDone(): Promise<void> {
        await this.earlierBuilt;
        while (this.storing && !this.closed) await nextSlice();
        clearTimeout(this.findForget);
        this.findCache = new WeakMap();
    }

    /** Every sub-agent as its row in the Agents list shows it (those a window wasn't sent: agentsFor). */
    agentList(): AgentRun[] {
        this.flush();
        return this.view.agents.map(listedAgent);
    }

    /** A sub-agent whole (the window has only what its list shows of it: AgentRun.partial). */
    agentWhole(agentId: string): AgentRun | null {
        const a = this.view.agents.find((x) => x.id === agentId);
        return a ? sentAgent(this.agentFull(a)) : null;
    }

    /**
     * Turns before `before` (session.turns), as they are now: what's been sent of them so far is in them (flushed first),
     * and what changes after goes as ops, in order after this. Undefined when the window's turns aren't this view's.
     */
    turnsBefore(before: string, o: { count?: number; through?: { seg: number; index: number }; all?: boolean; fold?: boolean; upTo?: number; after?: string }): SessionTurnsPage | undefined {
        this.flush();
        const all = this.view.turns;
        let at = all.findIndex((t) => t.id === before);
        if (at < 0) return undefined;
        // Those not read from the store yet: as many as the page needs (back to a message or all of them: all; a gap's
        // turns are after some that are here, so they are too).
        if (this.unread && o.after === undefined) {
            if (o.all || o.through) this.readStored();
            else this.readStored(Math.max(1, Math.min(o.count ?? 40, 1000)) - at);
            at = all.findIndex((t) => t.id === before);
        }
        // The turns of a gap the window has, after `after` (the last before it): the next `count` of them.
        if (o.after !== undefined) {
            const start = all.findIndex((t) => t.id === o.after) + 1;
            if (start <= 0 || start > at) return undefined;
            const end = Math.min(at, start + Math.max(1, Math.min(o.count ?? 40, 1000)));
            return { ...this.page(all.slice(start, end), start, o.fold), skipped: at - end };
        }
        // A capped jump must include the target, even when it is fewer
        // than the default 40 turns back from the start of the window.
        const count = o.through && o.upTo ? Math.min(o.count ?? 40, o.upTo) : o.count ?? 40;
        let from = Math.max(0, at - Math.max(1, Math.min(count, 1000)));
        if (o.all) from = 0;
        else if (o.through) {
            // Back to the turn holding that message: the last one placed at or before it, as the window finds it (turnAt).
            const { seg, index } = o.through;
            let holder = -1;
            for (let i = 0; i < at; i++) {
                const p = all[i]!.pos;
                if (p && (p.seg < seg || (p.seg === seg && p.index <= index))) holder = i;
            }
            if (holder >= 0) from = Math.min(from, holder);
        }
        // Back to a turn far before those the window has: a page from it, not every turn down to them (a find at the
        // start of a 100,000-item session sent 21.7 MB): the rest is a gap the window fills as it's read down to.
        const end = o.upTo !== undefined && !o.all ? Math.min(at, from + Math.max(1, o.upTo)) : at;
        return { ...this.page(all.slice(from, end), from, o.fold), ...(end < at ? { skipped: at - end } : {}) };
    }

    /** `turns` as they're sent, with their sub-agents: what's earlier counted (`earlier`). */
    private page(turns: Turn[], earlier: number, fold?: boolean): SessionTurnsPage {
        const ids = new Set(turns.map((t) => t.id));
        const sent = turns.map((t) => this.sent(t, fold));
        const folded = foldedIds(sent);
        const agents = this.view.agents.filter((a) => ids.has(a.turnId)).map((a) => (folded?.has(a.turnId) ? listedAgent(a) : sentAgent(this.agentFull(a))));
        return { turns: sent, earlier: earlier + (this.unread?.turns ?? 0), seq: this.batch, ...(agents.length ? { agents } : {}) };
    }

    /** `sent`: what the windows are sent of it, when it's not the same (a copy, not shared with the view). */
    private op(o: SessionOp, sent?: SessionOp) {
        // A change to a turn kept as its head (turn-store.ts) is made to it whole, and it's put in the store again.
        const changes = "turnId" in o && this.store ? findTurn(this.view, o.turnId) : undefined;
        if (changes) {
            this.build(changes);
            this.changed.add(changes);
        }
        // So is a change to a sub-agent's.
        const agent = this.store && (o.op === "agent.patch" || o.op === "agent.block" || o.op === "agent.block.patch" || o.op === "agent.append") ? this.view.agents.findLast((a) => a.id === o.id) : undefined;
        if (agent) {
            this.buildAgent(agent);
            this.agentChanged.add(agent);
        }
        // The view mustn't share objects with what's still to be sent (it changes them); text appended to a block is
        // only read (most ops while a reply streams), so it isn't copied.
        applyOp(this.view, sent || o.op === "append" || o.op === "agent.append" ? o : structuredClone(o));
        // One gone (the list is shorter): one that was kept as its head may be among the latest now.
        if (o.op === "turn.remove" && this.store) {
            this.buildLatest();
            // The turns after it are a place earlier: the one that was where trimBuilt looks from may be before it now.
            this.trimmedTo = Math.max(0, this.trimmedTo - 1);
        }
        // A turn gone by beyond the latest: let go of, once put in the store (started once a session has grown long).
        // Not while the earlier turns are still being built (a first open's): that puts them all in the store once it's
        // done. Started now as well, the build's would start it again from scratch, with these let go of already.
        if (o.op === "turn" && !this.earlierBuilt) {
            if (this.store) this.trimBuilt();
            else if (this.view.turns.length > KEEP_BUILT + EXTRA_BUILT) this.storeOlderSoon(TurnStore.of(this.session.path, this.id, [this.session.path, this.ui.path]));
        }
        this.noteStep(o);
        this.outbox.push(sent ?? o);
        const delay = opDelay(o, () => this.engine.sessionShown(this.id));
        const due = performance.now() + delay;
        if (this.flushTimer && this.flushDue <= due) return;
        clearTimeout(this.flushTimer);
        this.flushDue = due;
        this.flushTimer = setTimeout(() => this.flush(), delay);
    }

    /** Where this session compacts on its own, in tokens of context (SessionState.compactAt). */
    private compactAt(): number | undefined {
        const m = this.model;
        if (!m) return undefined;
        return sessionCompactAt({ model: m, accountId: this.session.accountId(m.provider), project: () => this.cliProject(), served: this.servedModel, settings: this.settings() });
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

    private setState(patch: Partial<SessionState>) {
        // Where it compacts follows the model, its account, the model served, the folder and the settings, any of
        // which a patch may follow (a settings reload patches MCP state): checked with each, from cached reads.
        if (this.view && !("compactAt" in patch)) {
            const at = this.compactAt();
            if (at !== this.view?.state.compactAt) patch = { ...patch, compactAt: at };
        }
        this.op({ op: "state", patch });
    }

    flush() {
        if (this.flushTimer) clearTimeout(this.flushTimer);
        this.flushTimer = undefined;
        // Into the log as it's shown (while it's being closed too, until the log is let go of).
        this.syncSteps();
        if (!this.outbox.length || this.closed) return;
        const ops = coalesce(this.outbox).map(lastProgress);
        this.outbox = [];
        this.batch++;
        this.engine.sendOps(this.id, this.batch, ops);
        // Kept a while for a window whose connection dropped (resume): text by its length, without writing it out.
        let bytes = 0;
        for (const o of ops) bytes += o.op === "append" || o.op === "agent.append" ? o.text.length + 80 : JSON.stringify(o).length;
        this.sentLately.push({ seq: this.batch, ops, bytes });
        this.sentLatelyBytes += bytes;
        while (this.sentLatelyBytes > RESUME_BYTES && this.sentLately.length) this.sentLatelyBytes -= this.sentLately.shift()!.bytes;
    }

    private setStatus(status: SessionState["status"]) {
        if (this.view.state.status === status) return;
        this.setState({ status });
        this.engine.sessionChanged(this);
    }

    private activity(label: string, detail?: string) {
        const cur = this.view.state.activity;
        if (cur?.label === label && cur.detail === detail) return;
        // A retry during an idle compaction is still one: the GUI keeps what takes over from it enabled.
        this.setState({ activity: { label, since: cur?.label === label ? cur.since : Date.now(), detail, ...(this.idleCompacting ? { idle: true } : {}) } });
    }

    // -----------------------------------------------------------------------
    // Model

    /** The model being set up (as it opens, or switched), if it is. */
    get modelSetup(): Promise<unknown> | undefined {
        return this.switching;
    }

    private track<T>(p: Promise<T>): Promise<T> {
        const t = p.finally(() => {
            if (this.switching === t) this.switching = undefined;
        });
        this.switching = t;
        return t;
    }

    private async initModel() {
        const candidates = [this.session.model, this.ws.settings.model ?? this.engine.fallbackModel].filter((r): r is string => Boolean(r && parseModelRef(r)));
        // The first that couldn't be used (the session's own, else the default): said once, by name, with what's used instead.
        let missed: string | undefined;
        const tell = async () => {
            if (!missed || !this.model) return;
            const why = (await unavailableReason(missed)) ?? (missed === this.session.model ? "The model this session used isn't available" : "The default model isn't available");
            this.notice(fallbackNotice(why, this.model), "warn");
        };
        for (const ref of new Set(candidates)) {
            if (await this.setModel(ref, { quiet: true })) return tell();
            // The session's own model, or (a new session) the default it would have started on. An older session that
            // never recorded one isn't told of a default it didn't use.
            if (ref === this.session.model || this.session.messageCount === 0) missed ??= ref;
        }
        let listings = this.engine.listings;
        let pick = defaultModelFrom(listings);
        if (!pick) {
            listings = await this.engine.refreshListings();
            pick = defaultModelFrom(listings);
        }
        if (pick && (await this.setModel(modelRef(pick), { quiet: true }))) return tell();
        this.setState({ model: undefined });
    }

    /** The user picked a model: a prompt sent while it's being set up waits, and starts with it. */
    switchModel(ref: string, opts: { persist?: boolean } = {}): Promise<boolean> {
        // After the one under way (the session's own, as it opens), so this one has the last word.
        const before = this.switching;
        return this.track((async () => {
            if (before) await before.catch(() => undefined);
            return this.setModel(ref, opts);
        })());
    }

    /** The model and, for a CLI, its account: what a resume waiting for a usage limit belongs to. */
    private limitIdentity(): string {
        return this.model ? `${modelRef(this.model)}|${this.session.accountId(this.model.provider)}` : "";
    }

    async setAccount(provider: string, id: string) {
        if (this.busy) throw new RpcError("Switch accounts once this response is done, or interrupt it first.", "busy");
        const selected = account(provider, id);
        const had = this.session.backends.get(provider)?.id;
        // Already this one (added again under the same id, #410): what waited for an account goes now.
        if (!this.session.setAccount(provider, selected.id)) return this.releaseForAccount(provider);
        this.schedules.cancelLimitResume("account");
        // The new account hasn't read the history: an idle compaction planned on the earlier one's cache would read it all afresh.
        if (this.agent?.accountChanged(provider)) this.idleCompact.disarm();
        // Another account may serve the alias as another model: known again from its first usage. Only for the
        // session's own CLI: another's account doesn't serve its model.
        const served = provider === this.model?.provider ? undefined : this.servedModel;
        this.servedModel = served;
        this.setState({ accounts: { "claude-code": this.session.accountId("claude-code"), codex: this.session.accountId("codex") }, servedModel: served });
        const name = getProvider(provider)?.name ?? provider;
        const how = switchHow(had, this.session.backends.get(provider)?.id, this.session.messageCount > 0);
        // One line between turns; where the CLI's model list comes from is the model picker's to say (#426).
        const switched = accountSwitch(provider, selected, name, how, had !== undefined && how !== "native");
        let line: TurnNotice | undefined;
        if (switched) {
            const r = this.session.recordSwitch(switched);
            this.switchNotice(r.notice, r.merged);
            line = r.notice;
        }
        // The CLI's process for this session is signed in as the earlier account: it goes now, with its background
        // work, so no turn it starts by itself (a report) can be taken over under the new account. Turns it started
        // that are waiting to be taken over, or that it starts while it's let go of, aren't (dropAdopt, #408).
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
        // Said under this switch's line while it's the latest; else (a prompt came meanwhile, or another switch's
        // line is said since) a line of their own, which says no switch: never this one's again (Session.recordStopped).
        if (stopped.length) {
            const r = this.session.recordStopped(line, { provider, cli: name, tasks: stopped });
            this.switchNotice(r.notice, r.merged);
        }
        this.releaseForAccount(provider);
    }

    // -----------------------------------------------------------------------
    // A removed CLI account (#410): nothing runs on an account the user didn't choose.

    /** The session's model is a CLI, and the account this session selected for it was removed: the CLI and the account's id. */
    private removedAccount(): { provider: string; id: string } | undefined {
        const provider = this.model?.provider;
        const id = provider ? removedAccount(provider, this.session.accountId(provider)) : undefined;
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
        return provider && this.queued.some((q) => q.account === provider) ? { provider, id: this.session.accountId(provider) } : undefined;
    }

    /** What the server runs itself, with no model (a `!command`, /loop, /schedules, /trust): it needs no account. */
    private runsHere(q: { text: string; literal?: boolean; attachments?: AttachedPart[] }): boolean {
        if (q.literal) return false;
        const t = q.text.trim();
        return (t.startsWith("!") && !q.attachments?.length) || /^\/(loop|schedules|trust)(?=\s|$)/i.test(t);
    }

    /**
     * The session's CLI account was removed: `q` (a message about to go) and what waits behind it are held, not
     * stored or sent, until the user picks an account for the CLI (releaseForAccount sends them then). The GUI's
     * model picker opens on its accounts (accountNeeded). `say`: the notice that asks for one.
     */
    private holdForAccount(gone: { provider: string; id: string }, q?: Omit<Queued, "id" | "mode">, say = true) {
        if (q) this.queued.push({ ...q, id: ++this.queueSeq, mode: "queue" });
        // Held since a restart, they wait for the user as they did; the rest wait for the account.
        for (const x of this.queued) if (!x.held || x.account) Object.assign(x, { held: true, account: gone.provider });
        this.queueUpdated();
        if (say) this.notice(removedAccountNote(getProvider(gone.provider)?.name ?? gone.provider, gone.id), "warn");
    }

    /** An account was picked for `provider`'s CLI (setAccount): the messages held for one go now, in order, each once. */
    private releaseForAccount(provider: string) {
        if (this.closed || this.model?.provider !== provider || this.removedAccount()) return;
        const held = this.queued.filter((q) => q.account === provider);
        if (!held.length) {
            // What waited for it meanwhile (a watch's events, a schedule) can go now.
            this.toolState.wakes?.poke();
            this.schedules.poke();
            return;
        }
        this.releaseHeld(held);
    }

    /**
     * Messages held for an account go, in order, each once: the first now (the session is busy at once, so what's
     * sent next waits behind them), the rest as queued ones do.
     */
    private releaseHeld(held: Queued[]) {
        for (const q of held) {
            q.held = undefined;
            q.account = undefined;
        }
        this.queueUpdated();
        // Busy (a message sent while the switch let the CLI go): they run when its turn ends, as queued ones do.
        if (!this.busy) void this.runQueued(false);
    }

    /** Why a message held for an account waits (Queued.account), for the queue's row. */
    private heldWhy(q: Queued): string {
        const provider = q.account!;
        const name = getProvider(provider)?.name ?? provider;
        const id = removedAccount(provider, this.session.accountId(provider));
        return id ? removedAccountNote(name, id) : `Held when this session's ${name} account was removed. Send it now, edit it or remove it.`;
    }

    /** Switch models. Returns false when the provider can't be used. */
    async setModel(ref: string, opts: { quiet?: boolean; persist?: boolean } = {}): Promise<boolean> {
        const parsed = parseModelRef(ref);
        const def = parsed && getProvider(parsed.provider);
        if (!parsed || !def) {
            if (!opts.quiet) this.notice(`Unknown model "${ref}"`, "error");
            return false;
        }
        let client: ProviderClient;
        try {
            client = await clientFor(parsed.provider);
        } catch (e) {
            if (!opts.quiet) this.notice(redact((e as Error).message), "error");
            return false;
        }
        let info = this.engine.listings.find((l) => l.provider.id === parsed.provider)?.models.find((m) => m.id === parsed.id) ?? resolveModelInfo(ref);
        if (!info) return false;
        if (!info.contextWindow && def.kind !== "anthropic") info = (await lookupModel(ref).catch(() => undefined)) ?? info;
        // Its folder is gone: the model is shown, and there's no agent to run anything.
        if (this.ws.absent) {
            this.model = info;
            this.setState({ model: modelSummary(info), effort: this.settings().effort });
            return true;
        }
        // The model it was on, if the conversation has begun (none to tell of before the first prompt).
        const prev = this.conversationStarted ? this.model : undefined;
        this.model = info;
        this.servedModel = undefined;
        if (this.view.state.servedModel !== undefined) this.setState({ servedModel: undefined });
        this.client = client;
        this.schedules.cancelLimitResume("model");
        // A CLI's own goal stays with that CLI: another provider doesn't carry it on, and it pauses there (#412). The
        // pause goes on while the agent takes the new model, never with the agent still on the CLI's (waited on below).
        const leaving = this.switchNativeGoal(this.agent?.model.provider, info);
        // Nor does the loop's go on with a CLI, which keeps goals of its own (and gets /goal and the tab's buttons).
        if (nativeGoals(info.provider)) {
            const dropped = this.goal.clear();
            const said = dropped && loopGoalDropped(dropped, info.provider);
            if (said) {
                this.session.recordNotice("info", said);
                this.notice(said, "info");
            }
        }
        this.classifier.setComplete((system, prompt, signal, o) => this.complete(system, prompt, signal, o));
        if (!this.agent) this.makeAgent();
        else {
            this.agent.setModel(info, client);
            this.agent.options.nativeWebSearch = this.nativeSearch();
            if (prev) this.agent.noteModelChange(modelRef(prev), info);
            // Before it, a note still queued (one a rewind to the start kept) would be about another model.
            else this.agent.dropStateNote("model");
        }
        await leaving;
        if (opts.persist) {
            try {
                updateSettings("user", this.ws.cwd, (s) => (s.model = ref));
                this.engine.reloadSettings();
            } catch (e) {
                this.notice(`Switched for this session only. ${redact((e as Error).message)}`, "warn");
            }
        }
        this.setState({ model: modelSummary(info), effort: this.settings().effort, fastMode: this.fastModeEnabled() });
        // A CLI whose account this session used was removed (#410): asked for now, and what's held waits for it.
        const gone = this.removedAccount();
        const held = this.queued.filter((q) => q.account);
        if (gone) {
            for (const q of held) q.account = gone.provider;
            if (held.length) this.queueUpdated();
            if (!opts.quiet) this.notice(removedAccountNote(def.name, gone.id, false), "warn");
        } else if (held.length && !opts.quiet) {
            // The user picked a model that runs without that account: where they chose to run, so what was held for
            // an account goes there now, once each, in order. Not as the session opens (quiet), on whatever model
            // it could open with: that isn't the user's choice, and they stay held.
            this.notice(`Sending ${held.length === 1 ? "the message" : `the ${held.length} messages`} held for an account to ${info.name ?? info.id}.`);
            this.releaseHeld(held);
        }
        return true;
    }

    /** A provider was removed or turned off: a session on it shows that its model can't run (its next message says why). */
    providerGone(provider: string) {
        if (this.model?.provider === provider) this.setState({ model: { ...modelSummary(this.model), unavailable: true } });
    }

    /** The model's details arrived (listings refreshed). */
    refreshModelInfo() {
        if (!this.model) return;
        const m = this.engine.listings.find((l) => l.provider.id === this.model!.provider)?.models.find((x) => x.id === this.model!.id);
        if (!m) return;
        this.model = m;
        if (this.agent) this.agent.model = m;
        this.setState({ model: modelSummary(m), fastMode: this.fastModeEnabled() });
    }

    /** A provider's key changed: rebuild the client, or deselect the model when the key is gone. */
    async keyChanged(providerId: string) {
        if (this.model?.provider !== providerId) {
            if (!this.model) await this.track(this.initModel());
            return;
        }
        try {
            this.client = await clientFor(providerId);
            this.agent?.setModel(this.model, this.client);
        } catch {
            this.model = undefined;
            this.client = undefined;
            // What it delegated stops with it.
            void this.agent?.dispose();
            this.agent = undefined;
            this.setState({ model: undefined });
            await this.track(this.initModel());
        }
    }

    private nativeSearch(): boolean {
        if (!this.model) return false;
        const def = getProvider(this.model.provider);
        const pref = this.settings().webSearch ?? "auto";
        return def?.kind === "anthropic" && /^https:\/\/api\.anthropic\.com$/.test(resolveBaseUrl(def)) && (pref === "auto" || pref === "anthropic");
    }

    /** One-shot completion on a cheap model (reviewer, titles, page summaries), or the session's own with `main`. */
    async complete(system: string, prompt: string, signal?: AbortSignal, opts?: { main?: boolean; review?: ReviewStage; target?: { model: ModelInfo; client: ProviderClient }; maxTokens?: number; stopped?: (reason: string | undefined) => void }): Promise<string> {
        let model = this.model!;
        let client = this.client!;
        if (opts?.target) ({ model, client } = opts.target);
        else if (opts?.review) {
            // The reviewer, or with none the session's own model.
            const r = await reviewTarget(this.settings().reviewModel);
            if (r) ({ model, client } = r);
        } else if (opts?.main) {
            // the session's own model
        } else ({ model, client } = await this.smallTarget());
        // Stopped while the model was being picked (the session closed): a CLI would still start for it.
        signal?.throwIfAborted();
        const res = await client.stream(
            // On Claude Code or Codex, through the session's account, not the CLI's default.
            { model, system, messages: [{ role: "user", content: [{ type: "text", text: redact(prompt) }] }], tools: [], maxTokens: opts?.maxTokens ?? 2048, effort: "low", lightweight: true, signal, account: this.session.accountId(model.provider), ...(opts?.review ? REVIEW_REQUEST[opts.review] : {}) },
            () => {},
        );
        if (res.usage) {
            const c = costOf(res.usage, model);
            this.session.recordUsage(modelRef(model), res.usage, c.usd, c.unknown);
            this.setState({ cost: this.session.cost, costUnknown: this.session.costUnknown, ...this.tokenTotals() });
        }
        opts?.stopped?.(res.stopReason);
        return opts?.review ? reviewText(res) : textOf(res);
    }

    /** Whether one-off requests (the /goal check) have a model that answers them: not Claude Code or Codex, which run whole turns only. */
    private helperAnswers(): boolean {
        return canAnswerOneOff(this.settings().smallModel, this.model?.provider);
    }

    /** A goal check or retry is coming: the session isn't free for other automatic prompts (scheduled ones). */
    goalPending(): boolean {
        return this.goal.pending();
    }

    /** Set once the constructor is done: before, the state is built, not patched. */
    private goalLive = false;

    /** The sidebar says Working between a goal's turns (a check, a retry), not Done. */
    private goalShowsRunning = false;

    /** Claude Code's or Codex's own goal, as it last reported it (src/agent/goal.ts NativeGoal). */
    private nativeGoal?: NativeGoal;
    /** After the running turn has been stopped: the /goal command that stopped it (clear, pause), sent to the CLI then. */
    private afterStop?: string;
    /**
     * The turn the user stopped, while it stops (interrupt): what waits goes on after it as its CLI has it
     * (afterStopRule), or goes back to the message box all the same (`back`).
     */
    private userStop?: { signal: AbortSignal; back: boolean };
    /** Turns of messages steered in that the stopped turn never took and that go on after it: out once it has stopped (unsteered). */
    private leaving: string[] = [];

    /** /goal goes to the session's agent CLI (Claude Code, Codex) rather than the loop here. */
    private nativeGoals(): boolean {
        return nativeGoals(this.agent?.model.provider ?? this.model?.provider);
    }

    private goalView() {
        return this.goal.view() ?? (this.nativeGoal ? nativeGoalView(this.nativeGoal, this.busy) : undefined);
    }

    /** The CLI's goal changed: shown, and its end said (Codex says when it's met; Claude Code says so itself). */
    private nativeGoalReported(g: NativeGoal | null) {
        const end = g && nativeGoalEnd(g);
        if (end) {
            // Said once, as it ends: Codex still reports a met goal at the start of later runs.
            if (this.nativeGoal?.condition === g!.condition) {
                const level = g!.status === "failed" ? "warn" : "info";
                this.session.recordNotice(level, end);
                this.notice(end, level);
            }
            g = null;
        }
        this.nativeGoal = g ?? undefined;
        this.goalChanged();
    }

    /** A CLI's goal paused as the session switched away from that CLI (#412): shown again, with how to go on, back on it. */
    private goalLeft?: NativeGoal;

    /**
     * The model switched from provider `from` to `to`. A CLI's own goal stays with that CLI: another provider doesn't
     * carry it on, and one going on pauses there, so the CLI starts no turns of its own for it while the session is on
     * another model (its background work goes on). Back on that CLI, a goal left paused shows again, and how to go on is said.
     */
    private async switchNativeGoal(from: string | undefined, to: ModelInfo) {
        const had = this.nativeGoal;
        if (had && had.provider !== to.provider) this.nativeGoalReported(null);
        const left = this.goalLeft;
        if (left && left.provider === to.provider) {
            this.goalLeft = undefined;
            this.nativeGoalReported(left);
            const message = nativeGoalBack(left);
            this.session.recordNotice("info", message);
            this.notice(message, "info");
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
                this.notice(message, "info");
            }
            const kept = paused ?? (had?.provider === from && had.status === "paused" ? had : undefined);
            if (kept) this.goalLeft = kept;
        }
    }

    private goalChanged() {
        if (this.closed || !this.goalLive) return;
        const view = this.goalView();
        this.setState({ goal: view });
        if (this.busy) {
            this.goalShowsRunning = false;
            return;
        }
        const label = view?.state === "checking" ? "Checking the goal" : view?.state === "waiting" ? (view.retryAt ? "Retrying after an error" : "Waiting for background tasks") : undefined;
        if (label && this.goal.pending()) {
            this.goalShowsRunning = true;
            this.activity(label);
            this.setStatus("running");
        } else if (this.goalShowsRunning && !this.goal.pending()) {
            this.goalShowsRunning = false;
            this.setState({ activity: undefined });
            this.setStatus("idle");
        }
    }

    /**
     * /goal on Claude Code or Codex: their own goals. What needs no turn is answered here (the goal as last
     * reported while one runs; Claude Code has no pause); a clear or pause mid-turn stops the turn and is sent
     * after; the rest goes to the CLI as a turn. False: it's sent as it is.
     */
    private nativeGoalCommand(text: string, args: string): boolean {
        const c = parseGoalCommand(args);
        if (c.kind === "invalid") throw new RpcError(c.message, "invalid");
        const claude = baseCli(this.nativeGoal?.provider) === "claude-code" || baseCli(this.agent?.model.provider ?? this.model?.provider) === "claude-code";
        if (claude && (c.kind === "pause" || c.kind === "resume")) {
            this.notice(c.kind === "pause" ? "Claude Code's goals don't pause: stop the turn (it carries on with your next message), or /goal clear." : "Claude Code carries on with the goal when you send a message.");
            return true;
        }
        if (!this.busy) return false;
        if (c.kind === "status") {
            this.notice(nativeGoalStatus(this.nativeGoal, true));
            return true;
        }
        if (c.kind === "clear" || c.kind === "pause") {
            this.afterStop = text;
            this.interrupt({ queueBack: true });
            return true;
        }
        return false;
    }

    /** /goal: answered at once, even while a turn runs (it isn't queued). */
    private async goalCommand(args: string, attachments?: AttachedPart[]) {
        const c = parseGoalCommand(args);
        if (c.kind !== "set" && attachments?.length) throw new RpcError("Only /goal <condition> takes attachments.");
        switch (c.kind) {
            case "invalid":
                throw new RpcError(c.message, "invalid");
            case "status": {
                const v = this.goal.view();
                const last = this.goal.last;
                if (v) return this.notice(`◎ Goal (${v.state}): ${v.condition}${v.lastReason ? `\nLast check: ${v.lastReason}` : ""}`);
                if (last && last.result !== "cleared") return this.notice(`${last.result === "met" ? "✓ Last goal achieved" : "✗ Last goal judged impossible"}: ${last.condition}`);
                return this.notice("No goal set. /goal <condition> keeps working, turn after turn, until the condition holds.");
            }
            case "clear": {
                const was = this.goal.clear();
                // A new goal sent mid-turn waits in the queue: cleared with it, not set after.
                const dropped = this.queued.filter((q) => !q.literal && queuedGoalSet(q.text) !== undefined);
                if (dropped.length) {
                    this.queued = this.queued.filter((q) => !dropped.includes(q));
                    this.queueUpdated();
                }
                return this.notice(goalClearedNotice(was, dropped.map((q) => queuedGoalSet(q.text)!)));
            }
            case "pause":
                if (!this.goal.active) return this.notice("No goal set");
                this.goal.pause("Paused with /goal pause. /goal resume continues it.");
                return;
            case "resume":
                if (!this.goal.active) return this.notice("No goal set. /goal <condition> sets one.");
                this.goal.resume();
                return;
            case "set": {
                if (!this.agent) await this.ready.catch(() => undefined);
                if (!this.agent) throw new RpcError(NO_MODEL);
                const { prompt, display } = this.goal.set(c.condition);
                if (!this.helperAnswers()) this.notice(`No model besides ${this.model?.name ?? "this one"} can check the goal, so it reports for itself each turn. Set a small model on another provider in Settings for an independent check.`);
                void this.startTurn(prompt, { display, kind: "command", attachments, goal: true }).catch((e) => this.notice(redact((e as Error).message), "error"));
                return;
            }
        }
    }

    /** MCP sampling: the session's own model, the server's token limit, and why it stopped. */
    private sampler(): Sampler {
        return async (system, prompt, signal, maxTokens) => {
            let stopReason: string | undefined;
            const text = await this.complete(system, prompt, signal, { main: true, maxTokens, stopped: (r) => (stopReason = r) });
            return { text, model: this.model ? modelRef(this.model) : "unknown", stopReason };
        };
    }

    /**
     * Who answers one-off requests (titles, summaries, git drafts): smallModel on whichever provider (Claude Code and
     * Codex answer them too, backends/one-off.ts), else a small model of the session's provider, else its own.
     */
    private async smallTarget(): Promise<{ model: ModelInfo; client: ProviderClient }> {
        const smallRef = this.settings().smallModel;
        const set = smallRef ? resolveModelInfo(smallRef) : undefined;
        if (set) {
            try {
                return { model: set, client: await clientFor(set.provider) };
            } catch {
                // Its provider was removed or turned off: as when none is set.
            }
        }
        let model = this.model!;
        let client = this.client!;
        const small = smallModelFor(model.provider, this.engine.listings);
        if (small) model = small;
        return { model, client };
    }

    tools(): Tool<any>[] {
        const native = this.nativeSearch();
        const off = this.settings().webSearch === "off";
        const skill = skillTool(this.ws.skills);
        return [...BUILTIN_TOOLS.filter((t) => !(t.name === "WebSearch" && (native || off)) && offered(t, this.settings())), ...(skill ? [skill] : []), ...CRON_TOOLS, ...SESSION_TOOLS, ...(this.toolState.suggest && this.guestOf === undefined ? SUGGEST_TOOLS.filter((t) => offered(t, this.settings())) : []), ...(this.toolState.notes?.scope() ? NOTE_TOOLS : []), ...(this.toolState.servers ? SERVER_TOOLS : []), ...(onServer() ? [] : THEME_TOOLS), ...this.ws.mcp.tools()];
    }

    private toolMeta(call: ToolCallPart): ToolMeta {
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
        if (this.workingIn) this.toolState.cwd = baseCli(provider) === "claude-code" ? this.ws.cwd : this.workingIn.path;
    }

    private makeAgent() {
        if (!this.model || !this.client) return;
        // Tasks the old one delegated stop with it.
        void this.agent?.dispose();
        this.placeAgent(this.model.provider);
        this.agent = new Agent({
            session: this.session,
            // Made in a worktree of its own, on no branch (createInOwnWorktree): its agent names the branch.
            ...(this.session.meta.from && !this.session.meta.onBranch ? { appendSystemPrompt: ownWorktreeNote(this.session.meta.startedOn) } : {}),
            ...(this.side ? { context: () => this.side?.context ?? [] } : {}),
            // Its CLI's session is a copy of its parent's: with the parent's system prompt too, which the prompt cache needs.
            ...(this.side?.fork ? { forkFrom: () => this.side?.fork, copyAgain: () => this.copyAgain(), beside: (copying: boolean) => this.parentNote(copying), appendSystemPrompt: this.side.fork.appendSystemPrompt } : {}),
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
                emit: (e) => this.onEvent(e),
                othersWorkingIn: (folders, since, all, until) => this.engine.othersIn(this, folders, since, all, until),
                anothersWorktrees: (places) => this.anothersWorktrees(places),
                madeSince: (since) => this.madeSince(since),
                askPermission: (req) => this.askPermission(req),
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
                    askQuestion: (q, options, multi) => this.askQuestion(q, options, multi),
                    askWhileWorking: (q, options, work) => this.askQuestion(q, options, false, work),
                    askQuestionAttaching: (q, options, multi, as) => this.askQuestionAttaching(q, options, multi, as),
                    approvePlan: (plan) => this.approvePlan(plan),
                    requestSecret: (name, purpose, signal) => this.requestSecret(name, purpose, signal),
                    requestSignIn: (req, signal) => this.requestSignIn(req, signal),
                    askSignIn: (req, then) => this.askSignIn(req, then),
                    confirm: (req, signal) => this.confirm(req, signal),
                    // Themes show in this machine's windows: a server's sessions have none of their own.
                    ...(onServer() ? {} : { showTheme: (id: string | null, entry?: ThemeEntry, replaced?: ThemeReplaced) => this.engine.showTheme(id, entry, replaced), themeWindows: () => this.engine.themeWindows(), themeShowing: () => this.engine.themeShowing() }),
                },
                drainQueued: (record, admit, id) => this.drainQueued(record, admit, id),
                drainWaiting: (record) => this.drainWaiting(record),
                unsteered: (steers) => this.unsteered(steers),
                placingTurn: () => this.pendingPrompt !== undefined,
                wake: (w) => this.adoptWake(w),
                backgroundChanged: () => {
                    // Named at once: one that's asking the user sends nothing more until it's answered, and its card outlives the turn.
                    for (const a of this.view.agents) if (a.status === "running" || a.status === "waiting") this.nameTask(a);
                    this.syncBackground();
                },
                // A task's end is a notice of the window's (notifyBackground), not a line in the transcript too.
                announcesBackgroundEnds: true,
            },
            helpers: {
                complete: (s, p, sig) => this.complete(s, p, sig),
                sample: this.sampler(),
                webSearch: async (query, signal) => {
                    const backend = await availableSearchBackend(this.settings().webSearch);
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
        // Left in Bypass, it opened in another mode: the model hears of it, as of any switch. Opened in Bypass, it hears
        // that: Bypass may have been picked just before it was left, with the model still told to plan.
        if (this.leftIn) this.agent.noteModeChange(this.leftIn, this.mode);
        else if (this.opened && this.mode === "bypassPermissions") this.agent.noteModeNow();
        this.opened = false;
        // A side chat's model hears what it is with the first question (an agent made again before then too).
        if (this.side && !this.side.fork && !this.session.messageCount) this.agent.addReminder(sideChatReminder(this.side.context));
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
        this.recordState();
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
        this.recordState();
    }

    rename(title: string) {
        // Shown and listed as it is: a key in the prompt it was made from stays out (on disk it's redacted anyway).
        const t = cleanTitle(redact(title));
        // A title still being made when it was closed.
        if (!t || this.closed) return;
        this.session.setTitle(t);
        this.setState({ title: t });
        // Where its suggestions' cards are, as the other sessions in its repository are told.
        this.engine.suggestionsKept(this);
        this.engine.sessionChanged(this);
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
        const turn = this.currentTurn();
        this.closeOpen();
        const block = liveNotice(this.newId(), level, text, data);
        // Shown, not kept (a backend's turn logs its steps, this among them): not in the turn store either.
        if (!this.backendTurns.has(turn.id)) this.liveOnly.add(block.id);
        this.op({ op: "block", turnId: turn.id, block });
    }

    /**
     * An account switch's notice (or the tasks one stopped), as the session kept it: when it took the place of the
     * switch before it (`merged`), that switch's line says it, where it is. The session's rule decides, not what's
     * shown since: a notice that isn't kept (a status line) doesn't split a run of switches live either, so a
     * reopened session shows the same lines (#426).
     */
    private switchNotice(n: TurnNotice, merged: boolean) {
        const provider = n.account?.provider;
        const at = merged && provider ? this.lastSwitchBlock(provider) : undefined;
        if (at) {
            this.op({ op: "block.patch", turnId: at.turnId, blockId: at.blockId, patch: { text: n.text, account: n.account } });
            return;
        }
        const turn = this.currentTurn();
        this.closeOpen();
        this.op({ op: "block", turnId: turn.id, block: noticeBlock(n, this.newId()) });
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

    /**
     * The turn it's in, for another session's agent to read: a CLI's reply isn't in the history until the turn ends or
     * a message joins it. A command the user runs themselves (`!command`) isn't a turn of the agent's.
     */
    liveTurn(): LiveTurn | undefined {
        const turn = this.busy && this.turnId ? findTurn(this.view, this.turnId) : undefined;
        if (!turn?.pos || turn.status !== "running") return undefined;
        // Compacted since it began: its messages, from the summary on, are all there is.
        if (turn.pos.seg !== this.segment) return { at: this.session.messageCount, steps: [], waitsFor: this.waitsFor() };
        // Not in the history yet: its hooks may still refuse it, and it was never said.
        if (!this.session.messageAt(turn.pos.index)) return undefined;
        const since = this.session.messages.slice(turn.pos.index);
        const steps = turn.blocks.flatMap((b): PeerStep[] => {
            if (b.t === "text") return [{ text: b.text }];
            if (b.t === "peer") return [{ from: b.from, message: b.text }];
            // A call still being written hasn't been made.
            if (b.t !== "tool" || b.status === "streaming") return [];
            // A plan is something said. Whole once it's kept (its call's input is cut), and not again after a CLI that
            // wrote it as its reply (Grok), or once it's in the history with the user's answer (asked.ts).
            const plan = b.name === "ExitPlanMode" ? String(this.session.plans.find((p) => p.id === b.id)?.text ?? b.input?.plan ?? "").trim() : "";
            return [...(plan && !turn.blocks.some((x) => x.t === "text" && x.text.trim() === plan) && (b.status === "awaiting" || !since.some((m) => answersPlan(m, plan))) ? [{ text: plan }] : []), { tool: b.name }];
        });
        const p = turn.prompt;
        const kind = p?.from || p?.wake ? "wake" : p?.command ? "command" : "prompt";
        return { at: turn.pos.index, prompt: { role: "user", content: [{ type: "text", text: p?.text ?? "" }], meta: { kind, ...(p?.from ? { from: p.from } : {}) } }, steps, waitsFor: this.waitsFor() };
    }

    /**
     * What the card that's up wants of the user (LiveTurn.waitsFor). Not a call's title: one cut short can hold part of a
     * secret the redactor no longer knows. Nor an MCP server's question, which is between the user and that server
     * (Agent's askQuestions): it can have a link that signs in whoever opens it.
     */
    private waitsFor(): string | undefined {
        const i = this.asks[0];
        switch (i?.kind) {
            case "permission": {
                const what = isShellTool(i.toolName) ? i.command : i.path;
                return `to allow ${i.toolName}${what ? `(${redact(what)})` : ""}`;
            }
            case "question":
                return i.attach ? `to answer “${i.question}”` : "to answer a question";
            case "plan":
                return "to approve its plan";
            case "secret":
                return `to enter ${i.name}`;
            case "signin":
                return `to sign in${i.name ? ` to ${i.name}` : ""}`;
            case "confirm":
                return `to answer “${i.title}”`;
        }
        return undefined;
    }

    /** The turn output goes to: the running one, or a new one without a prompt. */
    private currentTurn(): Turn {
        const t = this.turnId ? findTurn(this.view, this.turnId) : undefined;
        if (t) return t;
        const last = this.view.turns[this.view.turns.length - 1];
        if (last && !last.prompt && !last.archived && !last.imported) return last;
        const turn: Turn = { id: this.newId(), blocks: [], status: "done", startedAt: Date.now() };
        this.op({ op: "turn", turn });
        return findTurn(this.view, turn.id)!;
    }

    private addBlock(block: Block): string {
        const turn = this.currentTurn();
        this.op({ op: "block", turnId: turn.id, block });
        return turn.id;
    }

    private patchBlock(blockId: string, patch: Partial<Block>, turnId = this.toolTurn.get(blockId) ?? this.turnId) {
        if (turnId) this.op({ op: "block.patch", turnId, blockId, patch });
    }

    private blockIn(turnId: string | undefined, id: string): Block | undefined {
        const t = turnId ? findTurn(this.view, turnId) : undefined;
        return t ? findBlock(t, id) : undefined;
    }

    /** Ends the text or thinking block being streamed. */
    /**
     * A reply is whole and the run may go on with nothing to show for a long while (Codex says nothing while it
     * writes a call's input): it reads as working again, not as writing, which shows no line. Held back, since
     * a turn's last reply is followed by its end at once, and the line would flash.
     */
    private replyOver() {
        this.replyStreaming = false;
        clearTimeout(this.replyTimer);
        this.replyTimer = setTimeout(() => {
            if (!this.replyStreaming && this.view.state.activity?.label === "Writing") this.activity("Working");
        }, REPLY_OVER_MS);
    }

    private closeOpen() {
        if (this.openThinking) {
            const b = this.blockIn(this.turnId, this.openThinking);
            if (b?.t === "thinking" && b.startedAt) this.patchBlock(b.id, { durationMs: Date.now() - b.startedAt });
        }
        this.openText = undefined;
        this.openThinking = undefined;
    }

    /** It did work: it goes up the sidebar, and its file says so (Session.worked). */
    private worked(at: number) {
        this.lastActive = at;
        this.session.worked(at);
    }

    private onEvent(e: AgentEvent) {
        // An idle compaction isn't the user's doing: the session doesn't move up the sidebar for it.
        // Nor is a figure its CLI gives once the turn is over.
        if (!this.idleCompacting && e.type !== "compacts_at") this.worked(Date.now());
        switch (e.type) {
            case "compacts_at":
                this.engine.compactAtReported();
                break;
            case "activity":
                if (e.text) this.activity(e.text);
                else this.setState({ activity: undefined });
                break;
            case "request_start": {
                this.closeOpen();
                const previous = e.continuation ? this.currentTurn().blocks.findLast((b) => b.t === "text") : undefined;
                const prefix = e.continuation ? assistantText(this.session.messages) : "";
                this.continuationText = previous?.t === "text" && prefix && previous.text === prefix ? { id: previous.id, prefix } : undefined;
                this.responseBlocks = [];
                this.responseTurn.clear();
                this.activity("Thinking");
                this.notePrompt();
                break;
            }
            case "text": {
                this.replyStreaming = true;
                if (this.continuationText) {
                    this.closeOpen();
                    this.openText = this.continuationText.id;
                    this.op({ op: "append", turnId: this.turnId!, blockId: this.openText, field: "text", text: redact(e.text) });
                    this.activity("Writing");
                    break;
                }
                if (!this.openText) {
                    this.closeOpen();
                    const id = this.newId();
                    this.responseTurn.set(id, this.addBlock({ t: "text", id, text: "" }));
                    this.openText = id;
                    this.responseBlocks.push(id);
                    this.activity("Writing");
                }
                this.op({ op: "append", turnId: this.turnId ?? this.currentTurn().id, blockId: this.openText, field: "text", text: redact(e.text) });
                break;
            }
            case "thinking": {
                if (!this.openThinking) {
                    this.closeOpen();
                    const id = this.newId();
                    this.responseTurn.set(id, this.addBlock({ t: "thinking", id, text: "", startedAt: Date.now() }));
                    this.openThinking = id;
                    this.responseBlocks.push(id);
                    // Keep the continued answer after its reasoning, visible outside the work fold.
                    const answer = this.continuationText && this.blockIn(this.turnId, this.continuationText.id);
                    if (answer) {
                        this.op({ op: "block.remove", turnId: this.turnId!, blockId: answer.id });
                        this.op({ op: "block", turnId: this.turnId!, block: answer });
                    }
                    this.activity("Thinking");
                }
                this.op({ op: "append", turnId: this.turnId ?? this.currentTurn().id, blockId: this.openThinking, field: "text", text: redact(e.text) });
                break;
            }
            case "tool_call_start": {
                this.closeOpen();
                const meta = this.toolMeta({ type: "tool_call", id: e.id, name: e.name, input: {} });
                const turnId = this.addBlock({ t: "tool", id: e.id, name: e.name, title: e.name, category: meta.category, status: "streaming", receiving: 0, ...(runsAgent(e.name) ? { agent: true } : {}) });
                this.toolTurn.set(e.id, turnId);
                this.responseBlocks.push(e.id);
                // Its input is still arriving: "Writing Write" read as a typo.
                this.activity(`Preparing ${e.name}`);
                break;
            }
            case "tool_call_delta": {
                const b = this.blockIn(this.toolTurn.get(e.id), e.id);
                if (b?.t !== "tool") break;
                const patch: Partial<ToolBlock> = { receiving: (b.receiving ?? 0) + e.partial.length };
                const so = this.argsSoFar.get(e.id) ?? "";
                if (so.length < PARTIAL_SCAN) {
                    const now = so + e.partial;
                    this.argsSoFar.set(e.id, now.slice(0, PARTIAL_SCAN));
                    // Redacted, as a call's whole input is (trimInput): a secret in a command shows as no more of it than that.
                    const input = trimInput(partialInput(now)) ?? {};
                    // Said once a field has arrived whole: the row names its file (or command) from then on.
                    if (Object.keys(input).length > Object.keys(b.input ?? {}).length) {
                        patch.input = input;
                        patch.title = this.toolMeta({ type: "tool_call", id: e.id, name: b.name, input }).title;
                    }
                }
                this.patchBlock(e.id, patch);
                break;
            }
            case "server_tool": {
                this.closeOpen();
                if (e.name === "web_search") {
                    const id = this.newId();
                    this.addBlock({ t: "tool", id, name: "WebSearch", title: `Web search${e.detail ? `: ${e.detail}` : ""}`, category: "network", status: "ok", summary: "Searched the web" });
                } else if (e.name === "web_search_result") {
                    const turn = this.currentTurn();
                    const last = [...turn.blocks].reverse().find((b) => b.t === "tool" && b.name === "WebSearch");
                    if (last) this.patchBlock(last.id, { output: redact(e.detail).slice(0, 4000) }, turn.id);
                }
                break;
            }
            case "assistant":
                this.finishResponse(e.message);
                this.replyOver();
                break;
            case "tool_start": {
                this.argsSoFar.delete(e.call.id);
                const turnId = this.toolTurn.get(e.call.id);
                const patch: Partial<ToolBlock> = {
                    title: e.title,
                    category: e.tool?.category as ToolCategoryId | undefined,
                    input: trimInput(e.call.input),
                    status: "running",
                    startedAt: Date.now(),
                    receiving: undefined,
                    ...this.jobOf(e.call),
                };
                if (turnId && this.blockIn(turnId, e.call.id)) this.patchBlock(e.call.id, patch, turnId);
                else {
                    const b = toolBlockFromCall(e.call, this.toolMeta(e.call));
                    this.toolTurn.set(e.call.id, this.addBlock({ ...b, ...patch } as ToolBlock));
                }
                // A sub-agent's call reads as what it's doing, not as Task(…).
                if (runsAgent(e.call.name)) this.activity("Agent working", String((e.call.input as { description?: unknown })?.description ?? ""));
                else this.activity(e.title);
                this.activityCall = { id: e.call.id, label: this.view.state.activity!.label };
                break;
            }
            case "tool_progress": {
                const turnId = this.toolTurn.get(e.id);
                if (turnId) this.op({ op: "append", turnId, blockId: e.id, field: "progress", text: redact(e.text) });
                break;
            }
            case "tool_approved":
                this.patchBlock(e.id, { approval: e.reason, sandboxed: e.sandboxed });
                break;
            case "tool_end":
                this.toolEnded(e.call, e.result, e.durationMs, e.title);
                // The model works out its next step: say so, not the call that just ended (as at a turn's start). A
                // call started since has the activity, and says itself.
                if (this.activityCall?.id === e.call.id) {
                    if (this.view.state.activity?.label === this.activityCall.label) this.activity("Thinking");
                    this.activityCall = undefined;
                }
                break;
            case "notice":
                // Its CLI compacted by itself, mid-turn: what its agent knew is already suggested went with it (compacted()).
                if (e.data?.compacted) this.toldSuggested.clear();
                this.notice(e.message, e.level, e.data);
                break;
            case "peer_message": {
                // Shown where it joined the turn, whole and from whom; taken back if it never reached the model.
                const turn = this.currentTurn();
                this.closeOpen();
                const block: PeerBlock = { t: "peer", id: this.newId(), from: { id: e.from.id, title: redact(e.from.title) }, text: redact(e.text) };
                this.peerBlocks.set(e.key, { turnId: turn.id, blockId: block.id });
                this.op({ op: "block", turnId: turn.id, block });
                break;
            }
            case "peer_withdrawn": {
                const at = this.peerBlocks.get(e.key);
                this.peerBlocks.delete(e.key);
                if (!at) break;
                this.op({ op: "block.remove", turnId: at.turnId, blockId: at.blockId });
                // A reopen mustn't show it joined.
                this.dropStep(at.turnId, at.blockId);
                break;
            }
            case "starts_over":
            case "retry": {
                // The partial response is thrown away and asked for again, or stays until it is (`keep`).
                const turnId = this.turnId;
                if (e.type === "starts_over" || !e.keep) {
                    if (this.continuationText) this.patchBlock(this.continuationText.id, { text: this.continuationText.prefix }, turnId);
                    if (turnId)
                        for (const id of this.responseBlocks) {
                            const from: string = this.responseTurn.get(id) ?? turnId;
                            this.op({ op: "block.remove", turnId: from, blockId: id });
                            // Its steps may have been let go already (a steer came after it).
                            if (!this.stepsLogged.get(from)?.has(id)) this.dropStep(from, id);
                        }
                    this.responseBlocks = [];
                    this.responseTurn.clear();
                    this.openText = this.openThinking = undefined;
                }
                if (e.type === "starts_over") this.setState({ activity: undefined });
                else this.activity(`Retrying${e.delayMs > 0 ? ` in ${Math.ceil(e.delayMs / 1000)}s` : ""} · Stop to cancel`, `${retryWords(e.reason).slice(0, 160)} (attempt ${e.attempt})`);
                break;
            }
            case "usage": {
                if (e.usage.resolvedModel) this.servedModel = parseModelRef(e.usage.resolvedModel)?.id ?? this.servedModel;
                // Which model the CLI served the alias as, on this account: a model's limit (Fable's) covers it or not. Kept
                // for the account too, for Home and other sessions on it.
                if (this.servedModel !== this.view.state.servedModel) {
                    this.setState({ servedModel: this.servedModel });
                    if (this.servedModel && this.model?.provider) this.engine.modelServed(this.model.provider, this.session.accountId(this.model.provider), this.model.id, this.servedModel);
                }
                // A backend says its context window with its usage (Claude Code's models list none): the ring can show now.
                const window = this.model?.contextWindow !== this.view.state.model?.contextWindow && this.model ? { model: modelSummary(this.model) } : {};
                this.setState({ contextTokens: e.contextTokens, cost: this.session.cost, costUnknown: this.session.costUnknown, ...this.tokenTotals(), ...window });
                if (e.contextTokens) this.contextAt.set(this.session.messageCount, e.contextTokens);
                break;
            }
            case "compact_start":
                if (!e.idle) this.activity("Compacting conversation");
                break;
            case "compact_end":
                this.compacted(e.summary, e.idle, e.kept);
                break;
            case "limits":
                this.engine.limitsReported(e.limits, e.partial, e.full);
                break;
            case "subagent":
                // A sub-agent on an agent CLI reports the same account's limits.
                if (e.event.type === "limits") this.engine.limitsReported(e.event.limits, e.event.partial, e.event.full);
                else this.subagentEvent(e.parentId, e.label, e.event);
                break;
            case "goal":
                // Not from a CLI the session has switched away from (its goal paused there as the switch went through).
                if (e.goal && e.goal.provider !== this.model?.provider) break;
                this.nativeGoalReported(e.goal);
                break;
            case "cli_commands":
                this.engine.cliCommandsReported(e.provider, this.ws.cwd, e.names);
                break;
            case "cwd":
                this.followCwd(e.cwd);
                break;
            case "turn_end":
                this.closeOpen();
                this.endTurn(e.reason);
                break;
        }
    }

    /** The finished model response: its text is the redacted copy the session stored. */
    private finishResponse(msg: { content: { type: string; text?: string }[]; stopReason?: string }) {
        this.closeOpen();
        const turnId = this.turnId;
        if (!turnId) return;
        // Redacted as each streamed piece was: an agent CLI's message isn't (a secret variable it printed, say).
        let texts = msg.content.filter((p) => p.type === "text").map((p) => redact(p.text ?? ""));
        if (this.continuationText) {
            this.patchBlock(this.continuationText.id, { text: this.continuationText.prefix + texts.join("") }, turnId);
            texts = [];
            this.continuationText = undefined;
        }
        // Each where it was streamed: the turn before one a message steered in meanwhile started (its words are that turn's).
        const at = (id: string) => this.responseTurn.get(id) ?? turnId;
        let streamed = this.responseBlocks.map((id) => this.blockIn(at(id), id)).filter((b): b is Block => b?.t === "text");
        const cutOffText = msg.stopReason === "max_tokens" && !msg.content.some((p) => p.type === "tool_call");
        if (cutOffText && texts.length) {
            texts = [texts.join("")];
            // Keep an answer that may continue in one Markdown block, after its reasoning.
            const first = streamed[0];
            for (const b of streamed) this.op({ op: "block.remove", turnId: at(b.id), blockId: b.id });
            if (first) this.op({ op: "block", turnId: at(first.id), block: first });
            streamed = first ? [first] : [];
        }
        streamed.forEach((b, i) => {
            const text = i === streamed.length - 1 ? texts.slice(i).join("") : texts[i];
            if (text === undefined || !text || (!text.trim() && !cutOffText)) this.op({ op: "block.remove", turnId: at(b.id), blockId: b.id });
            else if (b.t === "text" && b.text !== text) this.patchBlock(b.id, { text }, at(b.id));
        });
        // Text the provider didn't stream (some send it all at the end).
        if (!streamed.length) for (const t of texts) if (t.trim() || (t && cutOffText)) this.addBlock({ t: "text", id: this.newId(), text: t });
        for (const id of this.responseBlocks) {
            const b = this.blockIn(at(id), id);
            if (b?.t === "thinking" && !b.text.trim()) this.op({ op: "block.remove", turnId: at(id), blockId: id });
        }
        this.responseBlocks = [];
        this.responseTurn.clear();
        // Its calls have arrived whole. Those not started yet wait their turn (a call runs after the one before it finishes), or, cut off or declined, never run.
        const notRun = msg.stopReason === "max_tokens" || msg.stopReason === "context_window_exceeded" || msg.stopReason === "refusal";
        for (const part of msg.content) {
            if (part.type !== "tool_call") continue;
            const call = part as unknown as ToolCallPart;
            this.argsSoFar.delete(call.id);
            const at = this.toolTurn.get(call.id);
            const b = this.blockIn(at, call.id);
            if (b?.t !== "tool" || b.status !== "streaming") continue;
            if (notRun) this.patchBlock(call.id, { status: "error", summary: "Not run", receiving: undefined }, at);
            else this.patchBlock(call.id, { status: "queued", title: this.toolMeta(call).title, input: trimInput(call.input), receiving: undefined, ...this.jobOf(call) }, at);
        }
    }

    /** A Bash call that started a background shell: what it said it was, for the calls that check on it. */
    private noteShell(call: ToolCallPart, summary: string | undefined) {
        const shell = call.name === "Bash" ? /^Running in background as (\S+)$/.exec(summary ?? "")?.[1] : undefined;
        const description = (call.input as { description?: unknown } | undefined)?.description;
        if (shell && typeof description === "string" && description.trim()) this.shellDescriptions.set(shell, description);
    }

    /** For a call about a background shell: the shell, as the call that started it described it. */
    private jobOf(call: ToolCallPart): Pick<ToolBlock, "job"> {
        if (call.name !== "BashOutput" && call.name !== "KillShell") return {};
        const input = (call.input ?? {}) as Record<string, unknown>;
        const id = String(input.bash_id ?? input.shell_id ?? "");
        const shell = this.toolState.shells.get(id);
        if (!shell) return {};
        // Redacted whole, before it's cut: a secret registered since, across the cut, would otherwise show its first part.
        const d = shell.monitor?.description ?? this.shellDescriptions.get(id);
        const label = redact(d ?? shell.command).trim().split("\n")[0]!.slice(0, 120);
        return { job: { label, startedAt: shell.startedAt } };
    }

    private toolEnded(call: ToolCallPart, result: ToolResult, durationMs: number, title?: string) {
        const turnId = this.toolTurn.get(call.id);
        if (!turnId || !this.blockIn(turnId, call.id)) {
            const b = toolBlockFromCall(call, this.toolMeta(call));
            this.toolTurn.set(call.id, this.addBlock(b));
        }
        this.keepPlan(call);
        const d = result.display;
        const shown = d?.body !== undefined ? d.body : result.content;
        const patch: Partial<ToolBlock> = { ...resultPatch(redact(shown || (result.isError ? result.content : "")), result.isError, runsAgent(call.name)), durationMs, progress: undefined };
        // What it did was only known at its end (a backend's web search): its title and input say so now.
        if (title) Object.assign(patch, { title, input: trimInput(call.input) });
        if (/^The user declined/.test(result.content)) patch.status = "denied";
        if (d?.summary) patch.summary = d.summary;
        if (result.images?.length) {
            patch.images = result.images.length;
            const keys = this.keepToolImages(result.images);
            if (keys.length) patch.imageKeys = keys;
        }
        // A new file (Write says "Wrote", an Edit with an empty old_string "Created"): no "before" side.
        if (d?.diff) patch.diff = fileDiff(d.diff.path, d.diff.before === "" && /^(Created|Wrote)\b/.test(d.summary ?? "") ? null : d.diff.before, d.diff.after);
        if (d?.diagnostics) patch.diagnostics = redactedReport(d.diagnostics);
        if (d?.answers) patch.answers = d.answers;
        this.patchBlock(call.id, patch, this.toolTurn.get(call.id));
        this.noteShell(call, d?.summary);
        const b = this.blockIn(this.toolTurn.get(call.id), call.id) as ToolBlock | undefined;
        this.noteMade(call, result, durationMs, b);
        this.ui.write({ t: "tool", id: call.id, summary: patch.summary, diff: patch.diff, diagnostics: patch.diagnostics, answers: patch.answers, durationMs, approval: b?.approval, sandboxed: b?.sandboxed, images: patch.images, imageKeys: patch.imageKeys, job: b?.job, at: Date.now() });
        if (call.name === "TodoWrite") this.setState({ todos: this.toolState.todos.map((t) => ({ ...t })) });
        // A Task's result is its sub-agent's report (a delegated task's comes when it settles), and so is a Skill's
        // that ran as its own agent (Claude Code may say it ended first, with no report) unless it failed or was declined:
        // that result is Claude Code's refusal, not the skill's. One still working (Claude Code's in the background) only
        // says it started: its report comes when it ends.
        const sub = reportsAgent(call.name, result.isError) ? this.view.agents.find((a) => a.id === call.id) : undefined;
        if (sub && sub.status !== "running" && sub.status !== "waiting") this.agentPatch(call.id, { report: redact(withoutActionsNote(result.content)) });
        if (patch.diff || b?.category === "edit") this.setState({ filesChanged: this.filesChanged(), edits: ++this.edits });
        this.syncShells();
    }

    private compacted(summary: string, idle?: boolean, kept?: boolean) {
        const current = this.turnId;
        // What its agent was told is already suggested, and the calls that made its own, went with what was compacted.
        this.toldSuggested.clear();
        // Claude Code or Codex compacting its own context leaves this session's history as it is.
        if (!this.backendModel()) {
            // Every turn's archived: those not read from the store yet too.
            try {
                this.readStored();
            } catch {
                // Not there to archive (the session is built from its logs next time).
            }
            this.segment++;
            if (this.runStart !== undefined) this.runStart = 0;
            // The running turn's prompt went on after the summary (not a reminder the compaction kept): it's there now.
            const moved = kept && current && this.session.messages[1] && isPrompt(this.session.messages[1]) ? 1 : undefined;
            // Everything before is out of the model's context now (and out of /rewind's reach).
            for (const t of this.view.turns) {
                if (t.id === current) {
                    if (moved !== undefined) this.movePrompt(t, moved);
                    else if (t.prompt?.index !== undefined) this.op({ op: "turn.patch", turnId: t.id, patch: { prompt: { ...t.prompt, index: undefined } } });
                    continue;
                }
                if (!t.archived) this.op({ op: "turn.patch", turnId: t.id, patch: { archived: true, prompt: t.prompt ? { ...t.prompt, index: undefined } : undefined } });
            }
        }
        if (current) this.addBlock({ t: "compact", id: this.newId(), summary: redact(summary), auto: true });
        else {
            // A backend-only marker has no place in the unchanged transcript;
            // giving it this segment's position would intercept earlier search hits.
            const turn: Turn = { id: this.newId(), blocks: [{ t: "compact", id: this.newId(), summary: redact(summary), auto: false, ...(idle ? { idle: true } : {}) }], status: "done", startedAt: Date.now(), ...(!this.backendModel() ? { pos: { seg: this.segment, index: -1 } } : {}) };
            this.op({ op: "turn", turn });
        }
        this.setState({ contextTokens: 0 });
        this.contextAt.clear();
        this.recordState();
    }

    /**
     * The running turn's prompt, kept by a compaction, is at `index` of the new
     * segment: its turn, the log's record of it, and its attachments are found
     * there, and it can be rewound to as before (replay shows it there, once).
     */
    private movePrompt(t: Turn, index: number) {
        const pos = { seg: this.segment, index };
        this.op({ op: "turn.patch", turnId: t.id, patch: { pos, ...(t.prompt?.index !== undefined ? { prompt: { ...t.prompt, index } } : {}) } });
        if (this.pendingPrompt) this.pendingPrompt = { ...this.pendingPrompt, ...pos };
        if (!this.uiTurn) return;
        const { prompt, ...start } = { ...this.uiTurn, ...pos };
        this.uiTurn = { ...start, ...(prompt ? { prompt } : {}) };
        // Started afresh there (the turn that started last), then which prompt it is, if that's known yet.
        this.ui.write({ t: "turn", ...start });
        if (prompt) this.ui.write({ t: "turn", ...start, prompt });
    }

    // What it does shows on its own (an AgentRun): the call's row opens it, so the row carries none of it.
    private subagentEvent(parentId: string, label: string, e: AgentEvent) {
        if (e.type === "subagent") return this.nestedAgentEvent(parentId, e);
        this.trackAgent(parentId, label, e);
    }

    /**
     * What a sub-agent's own sub-agent does (a delegated Codex task's spawn,
     * say): an agent of its own, under its parent, from the call in the
     * parent's activity that started it. Its label (the parent's, then its
     * own) is the one its permission prompts come with.
     */
    private nestedAgentEvent(parentId: string, e: Extract<AgentEvent, { type: "subagent" }>): void {
        if (e.event.type === "subagent") return this.nestedAgentEvent(e.parentId, e.event);
        this.trackAgent(e.parentId, e.label, e.event, parentId);
    }

    // -----------------------------------------------------------------------
    // Sub-agents: the bar above the input and each one's activity

    private agentPatch(id: string, patch: Partial<Omit<AgentRun, "id" | "blocks">>) {
        this.op({ op: "agent.patch", id, patch });
    }

    /** A sub-agent's run, from its call: in a turn, or (a sub-agent's own) in its parent's activity, on its parent's model unless the call names one. */
    private startAgent(id: string, parent?: string, label?: string): AgentRun | undefined {
        const own = this.model && modelRef(this.model);
        if (parent === undefined) {
            const turnId = this.toolTurn.get(id);
            const call = turnId ? this.blockIn(turnId, id) : undefined;
            if (!turnId || call?.t !== "tool") return undefined;
            const run = agentFromCall(call, turnId, own);
            // A call that isn't one of the agent tools can still run a sub-agent (Claude Code's Skill, for a skill
            // that runs as its own agent, as /code-review does): its row is then that agent's, its steps a click away.
            if (!call.agent && call.name === "Skill") this.op({ op: "block.patch", turnId, blockId: id, patch: { agent: true } });
            // Claude Code's SendMessage resuming a sub-agent an earlier process started (#458): its run is that call's, named as the CLI names the agent, with what it was sent.
            const resumed = call.name === "SendMessage" ? { description: label ? redact(label) : run.description, prompt: typeof call.input?.message === "string" ? call.input.message : run.prompt } : {};
            this.op({ op: "agent", agent: { ...run, ...resumed, startedAt: Date.now() } });
        } else {
            const p = this.view.agents.find((x) => x.id === parent);
            const call = p?.blocks.find((b) => b.id === id);
            if (!p || call?.t !== "tool") return undefined;
            const run = agentFromCall(call, p.turnId, own);
            this.op({ op: "agent", agent: { ...run, parentId: p.id, model: run.model ?? p.model, startedAt: Date.now() } });
        }
        return this.view.agents.find((x) => x.id === id);
    }

    /** Which delegated task a sub-agent's row is, once it's one: a Task its call waited on is only when a message ends that wait. */
    private nameTask(a: AgentRun) {
        if (a.taskId) return;
        const task = this.agent?.delegatedTasks.find((t) => t.callId === a.id);
        if (task) this.agentPatch(a.id, { taskId: task.id, effort: task.effort, ...(a.model || !this.model || task.model === modelRef(this.model) ? {} : { model: task.model }) });
    }

    private trackAgent(id: string, label: string, e: AgentEvent, parent?: string) {
        let a = this.view.agents.find((x) => x.id === id);
        if (!a || a.replayed) {
            a = this.startAgent(id, parent, label);
            if (!a) return;
        }
        this.agentLabels.set(id, label);
        this.nameTask(a);
        // A new turn of one that had ended (Codex's, messaged after it answered): it's running again, and its next answer is its report.
        if (e.type === "request_start" && a.endedAt !== undefined && a.status !== "running" && a.status !== "waiting") {
            this.agentText.delete(id);
            this.agentPatch(id, { status: "running", endedAt: undefined, report: undefined, turnAfter: a.blocks.at(-1)?.id ?? a.turnAfter });
        }
        switch (e.type) {
            case "activity":
                this.agentPatch(id, { activity: e.text });
                break;
            case "request_start":
                this.agentFrom.set(id, this.agentSaid(a).length);
            // fallthrough
            case "thinking":
                if (a.activity !== "Thinking" && a.status === "running") this.agentPatch(id, { activity: "Thinking" });
                break;
            case "text": {
                let blockId = this.agentText.get(id);
                if (!blockId) {
                    blockId = this.newId();
                    this.agentText.set(id, blockId);
                    this.agentFrom.delete(id);
                    this.op({ op: "agent.block", id, block: { t: "text", id: blockId, text: "" } });
                }
                this.op({ op: "agent.append", id, blockId, field: "text", text: redact(e.text) });
                if (a.activity !== "Writing") this.agentPatch(id, { activity: "Writing" });
                break;
            }
            case "assistant":
                if (e.answer?.trim()) this.agentPatch(id, { report: e.answer.trim() });
                break;
            case "tool_call_start":
                this.agentText.delete(id);
                this.agentPatch(id, { activity: `Preparing ${e.name}` });
                break;
            case "tool_start": {
                this.agentText.delete(id);
                const block: ToolBlock = { ...toolBlockFromCall(e.call, { title: e.title, category: e.tool?.category as ToolCategoryId | undefined }), startedAt: Date.now(), ...this.jobOf(e.call) };
                this.op({ op: "agent.block", id, block });
                this.agentPatch(id, { toolCount: a.toolCount + 1, activity: e.title });
                break;
            }
            case "tool_progress":
                this.op({ op: "agent.append", id, blockId: e.id, field: "progress", text: redact(e.text) });
                break;
            case "tool_approved":
                this.op({ op: "agent.block.patch", id, blockId: e.id, patch: { approval: e.reason, sandboxed: e.sandboxed } });
                break;
            case "tool_end": {
                const d = e.result.display;
                const shown = d?.body !== undefined ? d.body : e.result.content;
                const patch: Partial<ToolBlock> = { ...resultPatch(redact(shown || (e.result.isError ? e.result.content : "")), e.result.isError, runsAgent(e.call.name)), durationMs: e.durationMs, progress: undefined };
                if (e.title) Object.assign(patch, { title: e.title, input: trimInput(e.call.input) });
                if (d?.summary) patch.summary = d.summary;
                if (d?.diff) patch.diff = fileDiff(d.diff.path, d.diff.before === "" && /^(Created|Wrote)\b/.test(d.summary ?? "") ? null : d.diff.before, d.diff.after);
                if (d?.diagnostics) patch.diagnostics = redactedReport(d.diagnostics);
                if (e.result.images?.length) {
                    patch.images = e.result.images.length;
                    const keys = this.keepToolImages(e.result.images);
                    if (keys.length) patch.imageKeys = keys;
                }
                this.op({ op: "agent.block.patch", id, blockId: e.call.id, patch });
                this.noteShell(e.call, d?.summary);
                this.noteMade(e.call, e.result, e.durationMs, this.view.agents.find((x) => x.id === id)?.blocks.find((x): x is ToolBlock => x.t === "tool" && x.id === e.call.id));
                // Its own sub-agent's call: the result is that one's report, as a Task's (or a Skill's) in a turn is (one still working only says it started).
                const sub = reportsAgent(e.call.name, e.result.isError) ? this.view.agents.find((x) => x.id === e.call.id && x.parentId === id) : undefined;
                if (sub && sub.status !== "running" && sub.status !== "waiting") this.agentPatch(sub.id, { report: redact(withoutActionsNote(e.result.content)) });
                break;
            }
            case "notice": {
                this.agentText.delete(id);
                const block = liveNotice(this.newId(), e.level, e.message, e.data);
                const owner = this.view.agents.find((x) => x.id === id);
                if (!owner || !this.backendTurns.has(owner.turnId)) this.liveOnly.add(block.id);
                this.op({ op: "agent.block", id, block });
                break;
            }
            case "starts_over":
            case "retry": {
                const cut = this.agentText.get(id);
                if (cut && (e.type === "starts_over" || !e.keep)) this.op({ op: "agent.block.patch", id, blockId: cut, patch: { text: this.agentSaid(a).slice(0, this.agentFrom.get(id) ?? 0) } });
                this.agentPatch(id, { activity: e.type === "retry" ? `Retrying: ${redact(retryWords(e.reason))} (attempt ${e.attempt})` : undefined });
                break;
            }
            case "usage":
                this.agentPatch(id, { tokens: a.tokens + e.usage.inputTokens + e.usage.outputTokens + (e.usage.cacheReadTokens ?? 0) });
                break;
            case "turn_end":
                this.agentEnded(id, e.reason);
                break;
        }
    }

    /** What the sub-agent's text under way says so far. */
    private agentSaid(a: AgentRun): string {
        const id = this.agentText.get(a.id);
        const b = id ? a.blocks.findLast((x) => x.id === id) : undefined;
        return b?.t === "text" ? b.text : "";
    }

    private agentEnded(id: string, reason: TurnEndReason) {
        this.agentText.delete(id);
        this.agentFrom.delete(id);
        const a = this.view.agents.find((x) => x.id === id);
        if (!a) return;
        // Said in its latest turn (not an answer of an earlier one, when this one gave none). Gone from the list: all of it is.
        const from = a.turnAfter ? a.blocks.findIndex((b) => b.id === a.turnAfter) + 1 : 0;
        const said = a.blocks.slice(from).reverse().find((b) => b.t === "text" && b.text.trim());
        const status: AgentRun["status"] = reason === "aborted" ? "stopped" : reason === "done" || reason === "max_turns" ? "done" : "failed";
        // Its last word is its report; one ending again (Claude Code saying so twice) takes the later.
        const report = (a.report === undefined || a.endedAt !== undefined) && said?.t === "text" ? said.text : undefined;
        this.agentPatch(id, { status, endedAt: Date.now(), activity: undefined, ...(report !== undefined ? { report } : {}) });
        this.syncAgent(id, true);
        // Its steps are written; what's kept of them to compare against can go.
        this.agentsLogged.get(id)?.blocks.clear();
        // One that outlived its turn changed that turn's row of it (what it did, its result) since the turn ended.
        if (a.turnId !== this.turnId) this.syncTurn(a.turnId, true);
        // A delegated task's result (its report, and why it ended) comes once it settles.
        const task = a.taskId ? this.agent?.delegatedTasks.find((t) => t.id === a.taskId) : undefined;
        if (task)
            void task.settled.then(() => {
                if (!task.result) return;
                this.agentPatch(id, { report: redact(withoutActionsNote(task.result.report)), status: task.status === "cancelled" ? "stopped" : task.status === "failed" ? "failed" : "done" });
                this.syncAgent(id, true);
            });
    }

    /** The running sub-agent a permission request comes from: by its tool call, or by the label it asks with. */
    private agentAsking(req: PermissionRequest): AgentRun | undefined {
        const live = this.view.agents.filter((a) => a.status === "running" || a.status === "waiting");
        if (req.callId) {
            const byCall = live.find((a) => a.blocks.some((b) => b.id === req.callId));
            if (byCall) return byCall;
        }
        return req.agentLabel ? live.find((a) => this.agentLabels.get(a.id) === req.agentLabel) : undefined;
    }

    /** Stop a delegated task by its sub-agent's id, or every one still running. Task sub-agents stop with the turn. */
    stopAgent(agentId?: string): number {
        if (!this.agent) return 0;
        // Only those still running: one that already ended keeps its own outcome.
        const running = this.agent.delegatedTasks.filter((t) => t.status === "running").map((t) => t.id);
        const taskId = agentId ? this.view.agents.find((x) => x.id === agentId)?.taskId : undefined;
        this.toolState.background?.stoppedByUser(agentId ? (taskId && running.includes(taskId) ? [taskId] : []) : running);
        if (!agentId) return this.agent.stopDelegated();
        const a = this.view.agents.find((x) => x.id === agentId);
        if (!a?.taskId) throw new Error(a ? "This sub-agent stops with the turn: interrupt it (Esc) to stop it." : "No such sub-agent.");
        return this.agent.stopDelegated(a.taskId);
    }

    private turnSnapshotFloor?: number;

    private latestCheckpoint(): number | undefined {
        const digest = this.session.historyDigest;
        return digest ? digest.latestCheckpoint : latestCheckpointOf(this.session.messages);
    }

    private snapshotId(): number | undefined {
        const id = this.latestCheckpoint();
        return id !== this.turnSnapshotFloor ? id : undefined;
    }

    private endTurn(reason: TurnEndReason) {
        this.argsSoFar.clear();
        const turnId = this.turnId;
        if (!turnId) return;
        const turn = findTurn(this.view, turnId);
        // A call whose work goes on in the background (a sub-agent the CLI keeps running past the turn): it ends when that does.
        const background = new Set((this.agent?.backgroundTasks() ?? []).flatMap((t) => (t.status === "running" && t.toolUseId ? [t.toolUseId] : [])));
        // Tool calls that never finished (interrupted, or not run after a denial).
        for (const b of turn?.blocks ?? []) {
            if (b.t === "tool" && b.status === "running" && background.has(b.id)) continue;
            if (b.t === "tool" && (b.status === "running" || b.status === "streaming" || b.status === "queued" || b.status === "awaiting")) {
                this.patchBlock(b.id, { status: reason === "aborted" ? "error" : "error", summary: reason === "aborted" ? "Interrupted" : "Not run", progress: undefined, receiving: undefined }, turnId);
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
                else if (b.status === "running" || b.status === "queued" || b.status === "awaiting") this.patchBlock(b.id, { status: "error", summary: reason === "aborted" ? "Interrupted" : "Not run", progress: undefined }, earlier.id);
                else continue;
                changed = true;
            }
            if (changed) this.syncTurnAll(earlier.id);
        }
        const status: TurnStatus = reason;
        const end = Date.now();
        this.op({ op: "turn.patch", turnId, patch: { status, endedAt: end, snapshotId: this.snapshotId() } });
        // What it did, then that it ended.
        this.syncTurnAll(turnId);
        this.stepsLogged.delete(turnId);
        if (this.uiTurn) this.ui.write({ t: "turn", ...this.uiTurn, end, status });
        this.uiTurn = undefined;
        this.engine.turnRunning(this, false);
        this.recordState();
        // The turn may have switched branches, here or in the worktree it works in.
        this.showWorkingIn(this.workingIn && this.worktreeAt(this.workingIn.path));
    }

    /**
     * The other worktree the session's latest work is in (SessionState.workedIn), as it is now; undefined once it's gone,
     * and while the agent works in another one (it moved there after: the header names that one).
     */
    /** `ownBranch`: SessionState.ownBranch. */
    private async workedIn(): Promise<{ worked?: WorkingIn; ownBranch?: true }> {
        try {
            // Where it made worktrees, only those are its own: another's there (its turns ran as that one worked) isn't.
            const all = await this.owned();
            // The one it works in itself (a new chat's own worktree) isn't another worktree. Its branch stands for its work
            // only until a turn of its has ended: from then it's This session that's counted, as everywhere (what its
            // turns wrote; a branch also holds what a merge brought in, and what was committed on it by hand).
            const isHome = (m: { path: string }) => this.isHome(m.path);
            const snapshots = this.turnSnapshots();
            const home = !snapshots?.sessionShown() && all.some((m) => m.ownBranch && isHome(m)) ? { ownBranch: true as const } : {};
            const made = all.filter((m) => !isHome(m));
            const owned = made.map((m) => m.path);
            // Where no turn recorded its work: the one on a branch of its own that last moved.
            const ownBranch = made.filter((m) => m.ownBranch);
            let latest: string | undefined;
            if (ownBranch.length) {
                const moved = await Promise.all(ownBranch.map((m) => lastMoved(m.made)));
                latest = ownBranch[moved.indexOf(Math.max(...moved))]!.path;
            }
            // Once it's made one (even one removed since), only those it made count.
            const path = await snapshots?.workedIn((await this.madeNow()).length ? { has: (p) => ownedPath(owned, p), latest } : undefined);
            if (path === undefined || this.closed) return home;
            // One it made, as git's files for it have it (no git run): what the session's turns changed there, or its
            // branch counted whole (owned) where it's of its own and no turn recorded work there (a session from before
            // turns did). Another, as `git worktree list` has it.
            const mine = made.find((m) => ownedPath([m.made.path], path));
            const whole = mine?.ownBranch && !(await snapshots?.sessionIn((p) => sameFolder(p, mine.made.path)));
            const w = mine ? { ...mine.now, ...(whole ? { owned: true as const } : {}) } : this.worktreeAt(path);
            return { worked: w && (!this.workingIn || this.workingIn.path === w.path) ? w : undefined, ...home };
        } catch {
            return {};
        }
    }

    /**
     * The worktrees the session made (noteMade, backfillMade) that are still there, as they were made: its own, each as
     * it is now. Not one whose folder was deleted (git lists it till it's pruned), or is another's now.
     */
    private async owned(): Promise<{ path: string; made: MadeWorktree; now: WorkingIn; ownBranch: boolean }[]> {
        if (!this.session.made.length) return [];
        const made = await madeWorktrees(this.ws.cwd).catch((): MadeWorktree[] => []);
        const kept = await this.madeNow();
        const mine = made.filter((w) => kept.some((m) => sameMade(m, w)));
        const now = await Promise.all(mine.map(worktreeNow));
        // On no branch, only the one it works in itself (a new chat's own starts so): another made so is to look at a commit.
        const own = await Promise.all(mine.map((w, i) => (now[i]?.branch ? onBranchOfItsOwn(w, now[i]!.branch!) : now[i]?.head && this.isHome(w.path) ? detachedOfItsOwn(w, now[i]!.head!) : false)));
        return mine.flatMap((w, i) => (now[i] ? [{ path: w.path, made: w, now: now[i]!, ownBranch: own[i]! }] : []));
    }

    /** The worktree at `path` is where the session itself works (a new chat's own), not another it made. */
    private isHome(path: string): boolean {
        const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
        return isInside(this.ws.cwd, path) || isInside(real(this.ws.cwd), real(path));
    }

    /**
     * A call of the session's (or a sub-agent's) ended: the worktrees made while it ran that it names are the session's
     * (worktree-owners.ts), kept with it. Read from git's folder for them (no git run), again only once one was added.
     */
    private noteMade(call: ToolCallPart, result: ToolResult, durationMs: number, block: ToolBlock | undefined) {
        // One refused never ran. One that ran: from when it began (after any question about it: its block's start is
        // then), as its duration says (some backends count the wait for an answer in it).
        if (block?.status === "denied" || (result.isError && DECLINED.test(result.content.slice(0, 500)))) return;
        const end = Date.now();
        const start = Math.max(end - (Number.isFinite(durationMs) && durationMs > 0 ? durationMs : 0), Math.min(block?.startedAt ?? 0, end));
        const noted = madeWorktrees(this.ws.cwd).then(async (made) => {
            if (this.closed) return;
            const fresh = made.filter((w) => !this.session.made.some((m) => sameMade(m, w)));
            if (!fresh.length) return;
            const mine = await this.notAnothers(madeByHow(fresh, [{ start, end, text: () => callText(call.input, result.content), asked: () => callText(call.input, undefined) }]));
            if (this.closed) return;
            for (const w of mine) this.session.addMade(w.path, w.at);
            if (mine.length) void this.claimMade();
            // Where its work is may be there now (no git run while it has one it made: the turn's end looks at the rest).
            if (mine.length) void this.owned().then((o) => o.length && this.updateWorkedIn());
        }, () => undefined);
        this.noting.add(noted);
        void noted.then(() => this.noting.delete(noted));
    }

    /** Calls that ended and are still being matched with the worktrees made while they ran (noteMade). */
    private noting = new Set<Promise<void>>();

    /** The worktrees it made since `since` (ms), once every call that has ended is matched (AgentHost.madeSince). */
    private async madeSince(since: number): Promise<string[]> {
        await Promise.all([...this.noting]);
        return (await this.madeNow()).filter((m) => m.at >= since - MADE_SLACK_MS).map((m) => m.path);
    }

    /**
     * Once, for a session from before worktrees were recorded as they were made (noteMade): its saved calls matched with
     * the worktrees made while they ran, the same way. Only turns that ran as one was made are read; nothing's written
     * for a session none was made during.
     */
    private async backfillMade() {
        if (this.session.madeScanned || this.closed) return;
        const made = await madeWorktrees(this.ws.cwd).catch((): MadeWorktree[] => []);
        if (this.closed || this.session.madeScanned) return;
        // Made since it was: a fork's copied calls (from before) don't make it the fork's.
        const todo = made.filter((w) => w.at >= this.session.meta.createdAt && !this.session.made.some((m) => sameMade(m, w)));
        if (!todo.length) return;
        // Built from its logs: its earlier turns are built after the latest (buildEarlier).
        await this.earlierBuilt;
        if (this.closed) return;
        const earliest = Math.min(...todo.map((w) => w.at));
        const covers = (t: { startedAt?: number; endedAt?: number }) => t.startedAt !== undefined && todo.some((w) => w.at >= t.startedAt! - MADE_SLACK_MS && w.at <= (t.endedAt ?? Date.now()) + MADE_SLACK_MS);
        const calls: CallWindow[] = [];
        const take = (blocks: readonly Block[], turnStart: number | undefined, turnEnd: number | undefined) => {
            for (const b of blocks) {
                // Not a call from before it was made (a fork's, copied), nor one refused.
                if (b.t !== "tool" || b.status === "denied" || (b.startedAt !== undefined && b.startedAt < this.session.meta.createdAt)) continue;
                // As it ran (noteMade): from its start, or (built again from the logs: none) its end in the GUI log, for
                // its duration; else (that log not read) its turn's.
                const ended = b.startedAt === undefined ? this.ui.tools.get(b.id)?.at : undefined;
                const start = b.startedAt ?? (ended !== undefined && b.durationMs !== undefined ? ended - b.durationMs : turnStart);
                if (start === undefined) continue;
                const end = b.startedAt === undefined && ended === undefined ? (turnEnd ?? start) : b.durationMs !== undefined ? start + b.durationMs : (turnEnd ?? start);
                calls.push({ start, end, text: () => callText(b.input, [b.title, b.summary, b.output].filter(Boolean).join("\n")), asked: () => callText(b.input, undefined) });
            }
        };
        for (const t of this.view.turns) {
            if (!covers(t)) continue;
            take(this.whole(t).blocks, t.startedAt, t.endedAt);
            for (const a of this.view.agents) if (a.turnId === t.id) take(this.agentFull(a).blocks, t.startedAt, t.endedAt);
        }
        // A long session's earlier turns the open didn't read: looked at in the store, back to the first one made.
        if (this.store?.partial) {
            const got = this.store.peekEarlier(covers, (h) => (h.endedAt ?? h.startedAt ?? Infinity) >= earliest - MADE_SLACK_MS);
            const turns = new Map(got.heads.map((h) => [h.head.id, h.head]));
            try {
                for (const h of got.heads) take(this.store.get<Turn>(h.at, h.len).blocks, h.head.startedAt, h.head.endedAt);
                for (const a of got.agents) if (a.at !== undefined && a.len !== undefined) take(this.store.get<AgentRun>(a.at, a.len).blocks, turns.get(a.head.turnId)?.startedAt, turns.get(a.head.turnId)?.endedAt);
            } catch {
                return;
            }
        }
        if (this.closed) return;
        const mine = await this.notAnothers(madeByHow(todo, calls));
        if (this.closed) return;
        for (const w of mine) this.session.addMade(w.path, w.at);
        this.session.setMadeScanned();
    }

    /** The worktrees it made that say so themselves by now (claimMade), by their entry, when they were made and how sure. */
    private claimed = new Set<string>();
    /** How much its calls say it made each one (by folder and when; MadeRank). Not kept over a restart: its note is. */
    private madeRank = new Map<string, MadeRank>();

    /**
     * Each worktree the session made says it's this session's (worktree-owners.ts claim), once: another session's turn
     * that works there then counts only what its own edits wrote (anothersWorktrees). Not one from before a fork: the
     * original's.
     */
    async claimMade() {
        if (!this.session.made.length) return;
        const forked = this.session.meta.forkOf?.at;
        const made = await madeWorktrees(this.ws.cwd).catch((): MadeWorktree[] => []);
        for (const w of made) {
            const rank = this.madeRank.get(`${w.path}\0${w.at}`) ?? 1;
            const key = `${w.gitDir}\0${w.at}\0${rank}`;
            if (this.claimed.has(key) || (forked !== undefined && w.at < forked) || !this.session.made.some((m) => sameMade(m, w))) continue;
            this.claimed.add(key);
            // A session that had taken it for its own (it printed its name) shows where its work is again.
            if (await claim(w.gitDir, this.id, rank, this.keptIn)) this.engine.worktreeClaimed(this);
        }
    }

    /** Another session's worktree says whose it is now: where this one's work is, read again. */
    ownershipChanged() {
        if (this.session.made.length) this.updateWorkedIn();
    }

    /**
     * The worktrees it made, but those that say another session did (one whose calls said so as much or more: it asked
     * for it by name, where this session's only printed it): what counts as its own. Such a one is off its record for
     * good, so it isn't its own again once it's removed. One that's gone stays its own, as it was.
     */
    private async madeNow(): Promise<{ path: string; at: number }[]> {
        if (!this.session.made.length) return [];
        const there = await madeWorktrees(this.ws.cwd).catch((): MadeWorktree[] => []);
        const out: { path: string; at: number }[] = [];
        for (const m of [...this.session.made]) {
            const w = there.find((x) => sameMade(m, x));
            if (!w || !(await this.madeByAnother(w.gitDir, this.madeRank.get(`${m.path}\0${m.at}`)))) out.push(m);
            else this.session.dropMade(m.path, m.at);
        }
        return out;
    }

    /** Of `places` (worktrees), the folders of those another session made: not this one, its side chat, or the session it's a side chat of. */
    private async anothersWorktrees(places: readonly { path: string; gitDir: string }[]): Promise<Set<string>> {
        const own = (await this.madeNow()).map((m) => m.path);
        const out = new Set<string>();
        await Promise.all(places.map(async (p) => {
            if (!ownedPath(own, p.path) && (await this.madeByAnother(p.gitDir))) out.add(p.path);
        }));
        return out;
    }

    /** The folder the session's file is kept in, by name: what its worktrees' notes say (claim), and where a note that names none is looked for. */
    private get keptIn(): string {
        return basename(dirname(this.session.path));
    }

    /**
     * The worktree whose entry is `gitDir` says another session made it; `rank`: how much this one's calls say it did.
     * Not a session this Cavvy home doesn't have (deleted, or another home's): its note counts as none, so what a
     * command does there is listed, as where no session made the worktree.
     */
    private async madeByAnother(gitDir: string, rank: MadeRank | 0 = 0): Promise<boolean> {
        const by = await madeBySession(gitDir);
        if (by === undefined || by.id === this.id || by.id === this.side?.of || this.engine.sideChatOf(by.id, this.id)) return false;
        if (!(await this.engine.sessionHere(by.id, by.keptIn ?? this.keptIn))) return false;
        // The first keeps it, unless this one's calls say more (it asked for it, where the other only printed its name).
        return by.rank >= rank;
    }

    /**
     * Of worktrees made as one of its calls ran and named by it (madeBy), those no other session made first: a call that
     * ran as another session made one, and names it (a message about it, a long command), didn't make it.
     */
    private async notAnothers(made: { made: MadeWorktree; rank: MadeRank }[]): Promise<MadeWorktree[]> {
        const theirs = await Promise.all(made.map((m) => this.madeByAnother(m.made.gitDir, m.rank)));
        const mine = made.filter((_, i) => !theirs[i]);
        for (const m of mine) this.madeRank.set(`${m.made.path}\0${m.made.at}`, m.rank);
        return mine.map((m) => m.made);
    }

    /** Asked again since: an earlier answer is let go. */
    private workedInAsked = 0;
    /**
     * The worktree at `path` was made for it (a new chat's own, recorded once it's started): counted as its own from
     * now, not once a turn ends, though it was looked for as it started.
     */
    addOwnWorktree(path: string, at: number) {
        this.session.addMade(path, at);
        this.madeRank.set(`${path}\0${at}`, 3);
        void this.claimMade();
        this.updateWorkedIn();
    }

    /** SessionState.workedIn read again (as the header shows the branches), set once it's known. */
    private updateWorkedIn() {
        const asked = ++this.workedInAsked;
        void this.workedIn().then(({ worked, ownBranch }) => {
            if (asked !== this.workedInAsked || this.closed || !this.view) return;
            if (JSON.stringify(worked) !== JSON.stringify(this.view.state.workedIn)) this.setState({ workedIn: worked });
            if (ownBranch !== this.view.state.ownBranch) this.setState({ ownBranch });
        });
    }

    /** The session's turn snapshots (none before it's saved). */
    private turnSnapshots(): TurnSnapshots | undefined {
        return TurnSnapshots.for(this.session, this.ws.cwd);
    }

    /** The other worktree the agent works in (SessionState.workingIn), as last shown. */
    private workingIn?: WorkingIn;

    /**
     * Where this session's calls, and its sub-agents', may have written since `since` (Date.now()), by the calls that
     * ran at some point since then (writesOf): another session's turn says so when it's where that turn worked too.
     */
    writesSince(since: number, until = Infinity): { own: { files: string[]; named: string[] }; agents: { id: string; label: string; files: string[]; named: string[] }[] } {
        // Running at some point since then: begun since, still running, or ended since (a long command begun before).
        const ran = (b: Block): b is ToolBlock => b.t === "tool" && b.startedAt !== undefined && b.startedAt <= until && (b.status === "running" || ((b.status === "ok" || b.status === "error") && (b.startedAt >= since || (b.durationMs !== undefined && b.startedAt + b.durationMs >= since))));
        const own = { files: [] as string[], named: [] as string[] };
        const here = this.workingIn?.path ?? this.ws.cwd;
        for (let i = this.view.turns.length - 1; i >= 0; i--) {
            const t = this.view.turns[i]!;
            // Turns end in order: one that ended before then, and those before it, ran nothing since.
            if (t.endedAt !== undefined && t.endedAt < since) break;
            // A sub-agent's call is its work, counted from its own steps.
            for (const b of t.blocks) {
                if (!ran(b) || runsAgent(b.name)) continue;
                const w = writesOf(b, here);
                own.files.push(...w.files);
                own.named.push(...w.named);
            }
        }
        const agents: { id: string; label: string; files: string[]; named: string[] }[] = [];
        for (const a of this.view.agents) {
            if (a.replayed || (a.endedAt !== undefined && a.endedAt < since)) continue;
            const w = a.blocks.map((b) => (ran(b) ? writesOf(b) : { files: [], named: [] }));
            const files = w.flatMap((x) => x.files), named = w.flatMap((x) => x.named);
            if (files.length || named.length) agents.push({ id: a.id, label: a.description || "Sub-agent", files, named });
        }
        return { own, agents };
    }

    /** The folders the session is open in: its own, and the worktree its agent works in, if it moved to one. */
    get folders(): string[] {
        return this.workingIn ? [this.ws.cwd, this.workingIn.path] : [this.ws.cwd];
    }
    /** The folder the agent last said it works in (AgentEvent cwd): Claude Code says so at each turn's start. */
    private reportedCwd?: string;

    /**
     * The other worktree of the session's repository `folder` is in, as the header shows it; undefined for the session's own.
     * `exclude`: one in .claude/worktrees (where Claude Code's EnterWorktree makes them) is kept out of the main checkout's
     * changes, as Cavvy's own are; other sessions there would list it as a new file.
     */
    private worktreeAt(folder: string, o: { exclude?: boolean } = {}): WorkingIn | undefined {
        if (folder === this.ws.cwd) return undefined;
        const w = workingWorktree(this.ws.cwd, folder);
        if (w?.managed && o.exclude) {
            try {
                excludeManagedWorktrees(mainCheckoutOf(this.ws.cwd));
            } catch {
                // Not excluded: it shows as a new folder there, as before.
            }
        }
        return w && { path: w.path, ...(w.branch ? { branch: w.branch } : {}), ...(w.detached && w.head ? { head: w.head } : {}) };
    }

    /** The agent works in `cwd` now: in another worktree of the session's repository, or not. Only a change is looked into. */
    private followCwd(cwd: string) {
        if (cwd === this.reportedCwd) return;
        this.reportedCwd = cwd;
        this.showWorkingIn(this.worktreeAt(cwd, { exclude: true }));
    }

    /** The worktree the agent works in (none: the session's own folder), kept with the session, and the branches the header shows. */
    private showWorkingIn(w: WorkingIn | undefined) {
        // Its folder gone, where its agent works can't be read: it stays as it was saved.
        if (this.closed || this.ws.absent) return;
        this.workingIn = w;
        this.session.setWorkdir(w?.path);
        const patch: Partial<SessionState> = {};
        if (JSON.stringify(w) !== JSON.stringify(this.view.state.workingIn)) patch.workingIn = w;
        const branch = gitBranch(this.ws.cwd);
        if (branch !== this.view.state.branch) patch.branch = branch;
        if (Object.keys(patch).length) this.setState(patch);
        this.updateWorkedIn();
    }

    // -----------------------------------------------------------------------
    // Interactions

    private interact(interaction: Interaction, attach?: AnswerAttach, attached?: (parts: AttachedPart[]) => void): Promise<InteractionResponse | undefined> {
        interaction.since ??= Date.now();
        return new Promise((resolve) => {
            this.pending.set(interaction.id, {
                interaction,
                resolve: (r, parts) => {
                    if (parts?.length) attached?.(parts);
                    resolve(r);
                },
                ...(attach ? { attach } : {}),
            });
            this.setState({ interactions: [...this.pendingList()] });
            if (!(interaction.kind === "question" && interaction.nonblocking)) this.setStatus("waiting");
            if (interaction.kind === "secret") return this.engine.notify(this, "question", `Asks you for ${interaction.name}`);
            if (interaction.kind === "signin") return this.engine.notify(this, "question", signInAsks(interaction));
            if (interaction.kind === "confirm") return this.engine.notify(this, "question", `${interaction.title}?`);
            const kind = interaction.kind;
            // A sub-agent's request says whose it is: the session's own agent didn't ask.
            const asker = kind === "permission" && interaction.agentLabel ? `Sub-agent "${interaction.agentLabel}" wants` : "Wants";
            // The heading's first letter only, and not a word in capitals (an MCP tool's "SQL query"): a name, a
            // key or what's typed in it stays as it's written.
            const h = interaction.kind === "permission" ? interaction.heading : "";
            const wants = /^\p{Lu}(?!\p{Lu})/u.test(h) ? h.charAt(0).toLowerCase() + h.slice(1) : h;
            this.engine.notify(this, kind, kind === "permission" ? `${asker} to ${wants}` : kind === "question" ? interaction.question : "Plan ready for your review");
        });
    }

    private pendingList(): Interaction[] {
        // A request that blocks the agent (especially an approval) comes first.
        const later = (i: Interaction) => (i.kind === "question" && i.nonblocking ? 1 : 0);
        return [...this.pending.values()].map((p) => p.interaction).sort((a, b) => later(a) - later(b));
    }

    /** `far`: from a window on another machine than this one. */
    respond(interactionId: string, r: InteractionResponse, far = false) {
        if (!r || typeof r !== "object") throw new RpcError("response must be an object");
        const p = this.pending.get(interactionId);
        if (!p) throw new RpcError("That request was already answered or has expired.", "expired");
        if (p.interaction.kind !== r.kind) throw new RpcError("The answer doesn't match the request.");
        if (r.kind === "confirm" && p.interaction.kind === "confirm") {
            const choice = r.choice === "yes" || (r.choice === "other" && p.interaction.other) ? r.choice : "no";
            return this.settle(interactionId, { kind: "confirm", choice });
        }
        // A step in a sign-in's card: the card stays until the sign-in itself is over.
        if (r.kind === "signin") {
            try {
                this.signIns.act(interactionId, signInAction(r), far);
            } catch (e) {
                throw new RpcError(e instanceof Error ? e.message : String(e), "invalid");
            }
            return;
        }
        // A bad value stays in the card for the user to fix; the message never quotes it.
        if (p.interaction.kind === "secret" && r.kind === "secret" && r.value !== undefined) {
            const bad = secretValueError(r.value, p.interaction.name);
            if (bad) throw new RpcError(bad, "bad_secret");
            r = { kind: "secret", value: r.value };
        }
        // What's attached to an answer is checked (and what's saved, saved) before the card goes: a refusal stays in it.
        if (r.kind === "question" && (r.images !== undefined || r.files !== undefined)) {
            if (!p.attach) throw new RpcError("Nothing can be attached to this answer.");
            const parts = answerAttachments(r, fileSaver(this.ws.cwd, this.id), p.attach);
            return this.settle(interactionId, { kind: "question", answers: Array.isArray(r.answers) ? r.answers : undefined }, parts);
        }
        // Only what was offered: "always" isn't, for a dangerous command.
        if (p.interaction.kind === "permission" && r.kind === "permission" && !p.interaction.options.some((o) => o.id === r.choice)) throw new RpcError("That isn't one of the choices offered.");
        this.settle(interactionId, r);
    }

    private settle(id: string, r: InteractionResponse | undefined, attached?: AttachedPart[]) {
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        const interactions = this.pendingList();
        this.setState({ interactions });
        const first = interactions[0];
        if (!first || (first.kind === "question" && first.nonblocking)) this.setStatus(this.busy ? "running" : "idle");
        else this.engine.sessionChanged(this);
        p.resolve(r, attached);
        // A question answered between turns (a plan handed off, say) may leave it idle.
        if (!this.pending.size) queueMicrotask(() => this.schedules.poke());
    }

    /** The sub-agent itself, or for a sub-agent's own, the one at the top it runs under (a delegated task, say). */
    private outermost(agentId: string): AgentRun | undefined {
        let a = this.view.agents.find((x) => x.id === agentId);
        for (let depth = 0; a?.parentId && depth < 8; depth++) a = this.view.agents.find((x) => x.id === a!.parentId);
        return a;
    }

    /** Permission prompts of an agent CLI's background sub-agents (PermissionRequest.background), by interaction id. */
    private backgroundAsks = new Set<string>();

    /**
     * Answer what's pending with nothing. At a turn's end, a delegated task still running keeps asking: it outlives
     * the turn. `keepBackground` (a turn's end, Esc): so does an agent CLI's background sub-agent.
     */
    private cancelInteractions(opts: { keepDelegated?: boolean; keepBackground?: boolean } = {}) {
        for (const [id, p] of [...this.pending]) {
            if (opts.keepBackground && this.backgroundAsks.has(id)) continue;
            // A sign-in's card goes when its sign-in does: one the turn waits on ends with the turn's own signal, and one left for the user stays.
            if (p.interaction.kind === "signin" && this.signIns.has(id)) continue;
            const agentId = p.interaction.kind === "permission" ? p.interaction.agentId : undefined;
            // A delegated task's own sub-agent asks for the task.
            const agent = agentId ? this.outermost(agentId) : undefined;
            if (opts.keepDelegated && agent?.taskId && (agent.status === "running" || agent.status === "waiting")) continue;
            this.settle(id, undefined);
        }
    }

    private async askPermission(req: PermissionRequest): Promise<PermissionResponse> {
        const { tool, input, decision } = req;
        // A rule kept for good ("always") isn't offered where it would allow far more than what's asked: a command asked
        // about for the file or hosts it names (the rule is for every such command, and is matched before those are
        // looked at), or what auto mode says it asks about every time. The choice for the session stays.
        const suggestions = (isShellTool(tool.name) && (decision.sensitive || decision.listedHosts?.length)) || decision.everyTime ? [] : (decision.suggestions ?? []);
        // Where the rule is saved: a worktree made for a session shares its main checkout's (localFolderOf).
        const projectName = basename(localFolderOf(this.ws.cwd));
        const it: PermissionInteraction = {
            kind: "permission",
            id: this.newId(),
            toolId: req.callId,
            toolName: tool.name,
            category: tool.category as ToolCategoryId,
            title: req.title,
            heading: "Use a tool",
            options: [{ id: "yes", label: "Allow once" }],
            dangerous: decision.dangerous,
            reason: decision.reason ? redact(decision.reason) : undefined,
            classifierReason: req.classifierReason ? redact(req.classifierReason) : undefined,
            plain: req.summary ? redact(req.summary) : undefined,
            plainLabel: req.summary ? "AI summary" : undefined,
            agentLabel: req.agentLabel,
        };
        // A shell grant is commands or paths (shown as code); any other is in words ("browser actions").
        if (decision.grant) it.options.push({ id: "session", label: isShellTool(tool.name) ? `Allow \`${redact(decision.grant.label)}\` for the session` : `Allow ${redact(decision.grant.label)} this session` });
        if (req.preview?.summary) it.summary = redact(req.preview.summary);
        if (isShellTool(tool.name)) {
            it.heading = tool.name === "Monitor" ? "Watch a command's output" : req.secrets?.length ? "Run a shell command with secrets" : "Run a shell command";
            it.command = redact(String(input.command ?? ""));
            if (input.description) it.description = redact(String(input.description));
            if (req.secrets?.length) it.secrets = [...req.secrets];
            if (decision.sandbox && Array.isArray(input.allowedHosts)) it.hosts = input.allowedHosts.map(String);
            if (!decision.dangerous && suggestions.length) {
                const label = suggestions.map((s) => s.replace(/^Bash\((.*?)(:\*)?\)$/, "$1")).join(", ");
                // On its button the commands are code: a backtick in one's name would end that early.
                it.options.push({ id: "always", label: `Always allow \`${label}\` in ${projectName}`, short: `Always allow \`${label.replaceAll("`", "'")}\`` });
            }
        } else if (tool.category === "edit") {
            const p = toolPath(tool.name, input) ?? "";
            const abs = p.startsWith("/") ? p : join(this.toolState.cwd, p);
            const exists = existsSync(abs);
            it.heading = tool.name === "Write" ? (exists ? "Overwrite a file" : "Create a file") : tool.name === "NotebookEdit" ? "Edit a notebook" : "Edit a file";
            it.path = displayPath(abs, this.ws.cwd);
            const diff = req.preview?.diff;
            const shown = diff && fileDiff(it.path, diff.before === "" && !exists ? null : redact(diff.before), redact(diff.after));
            // Nothing that changes (a file written with what it already holds) leaves no empty diff in the card.
            if (shown && (shown.hunks.length || shown.note)) it.diff = shown;
            if (diff && !shown?.note && hidesChange(diff.before, diff.after)) it.reason = it.reason ? `${it.reason.replace(/\.$/, "")}. ${HIDDEN_CHANGE}` : HIDDEN_CHANGE;
            if (decision.offerAcceptEdits) it.options.push({ id: "session-edits", label: "Allow all edits this session" });
            else if (suggestions.length) it.options.push({ id: "always", label: `Allow edits in ${suggestions[0]!.replace(/^Edit\(\/?(.*?)\/\*\*\)$/, "$1")} this session` });
        } else if (tool.category === "read") {
            it.heading = "Read outside the workspace";
            it.path = toolPath(tool.name, input) ?? "";
            if (suggestions.length) it.options.push({ id: "always", label: `Allow reading ${suggestions[0]!.replace(/^Read\(\/?(.*?)\/\*\*\)$/, "$1")} this session` });
        } else if (tool.name === "WebFetch") {
            it.heading = "Fetch a web page";
            it.url = String(input.url ?? "");
            if (input.prompt) it.description = redact(String(input.prompt).slice(0, 300));
            if (suggestions.length) it.options.push({ id: "always", label: `Always allow ${suggestions[0]!.replace(/^WebFetch\(domain:(.*)\)$/, "$1")}` });
        } else if (SIMULATOR_TOOL_HEADINGS[tool.name]) {
            // What it does ("Start iPhone 17", "Tap e4 on the simulator") heads the prompt where the preview says.
            it.heading = req.preview?.summary ? redact(req.preview.summary) : SIMULATOR_TOOL_HEADINGS[tool.name]!;
        } else if (COMPUTER_TOOL_HEADINGS[tool.name]) {
            // What it does in which app ("Click button "Save" in Notes"), and a long text it types in full.
            it.heading = req.preview?.summary ? redact(req.preview.summary) : COMPUTER_TOOL_HEADINGS[tool.name]!;
            if (req.preview?.body) it.command = redact(req.preview.body);
            if (suggestions.length && decision.grant) it.options.push({ id: "always", label: `Always allow ${redact(decision.grant.label)} in ${projectName}`, short: `Always allow ${redact(decision.grant.label)}` });
        } else if (BROWSER_TOOL_HEADINGS[tool.name]) {
            it.heading = BROWSER_TOOL_HEADINGS[tool.name]!;
            if (tool.name === "BrowserNavigate") it.url = String(input.url ?? "");
            else if (tool.name === "BrowserAct") {
                // What it does to which element ("Click button "Save""), on the page it's on.
                if (req.preview?.summary) it.heading = redact(req.preview.summary);
                const page = req.preview?.body ? redact(req.preview.body).replace(/^https?:\/\//, "").replace(/\/$/, "") : "";
                it.where = page ? `In the browser · ${page}` : "In the browser";
            } else {
                if (req.preview?.body) it.command = redact(req.preview.body);
                if (req.preview?.summary && req.preview.summary !== it.heading) it.description = redact(req.preview.summary);
            }
            if (suggestions.length) it.options.push(tool.name === "BrowserNavigate" ? { id: "always", label: `Always allow ${suggestions[0]!.replace(/^WebFetch\(domain:(.*)\)$/, "$1")}` } : { id: "always", label: `Always allow in ${projectName}`, short: "Always allow" });
        } else if (GIT_TOOL_HEADINGS[tool.name] ?? GITHUB_TOOL_HEADINGS[tool.name]) {
            it.heading = (GIT_TOOL_HEADINGS[tool.name] ?? GITHUB_TOOL_HEADINGS[tool.name])!;
            if (req.preview?.body) it.command = redact(req.preview.body);
            if (req.preview?.summary) it.description = redact(req.preview.summary);
            if (suggestions.length) it.options.push({ id: "always", label: `Always allow in ${projectName}`, short: "Always allow" });
        } else if (tool.name === "SendToSession" || tool.name === "StartSession") {
            // To which session ("Send a message to “Fix login”"), and all it's told, scrolling as a command does.
            it.heading = req.preview?.summary ? redact(req.preview.summary) : tool.name === "StartSession" ? "Start a session" : "Send a message to another session";
            if (req.preview?.body) it.command = redact(req.preview.body);
            if (suggestions.length) it.options.push({ id: "always", label: `Always allow in ${projectName}`, short: "Always allow" });
        } else if (tool.name === "Workflow") {
            // An agent CLI's workflow (Antigravity's run_workflow): the script it would run, as a command's card shows it.
            it.heading = "Run a workflow";
            const script = [input.Script, input.script, input.ScriptPath, input.scriptPath].find((v) => typeof v === "string" && v.trim());
            if (script) it.command = redact(String(script));
            const what = [input.Description, input.description].find((v) => typeof v === "string" && v.trim());
            if (what) it.description = redact(String(what));
        } else if (tool.category === "mcp") {
            // Its own name in words ("Create issue"), and the server it's from.
            const m = /^mcp__(.+?)__(.+)$/.exec(tool.name);
            const words = m ? m[2]!.replace(/[_-]+/g, " ").trim() : tool.name;
            it.heading = words.charAt(0).toUpperCase() + words.slice(1);
            if (m) it.where = `From ${m[1]}`;
            // Its arguments, when it has any (a CLI may not say them: Antigravity's asks don't).
            if (Object.keys(input).length) it.json = redact(JSON.stringify(input, null, 2)).slice(0, 6000);
            if (suggestions.length) it.options.push({ id: "always", label: `Always allow in ${projectName}`, short: "Always allow" });
        }
        it.options.push({ id: "no", label: "Deny" });
        // A sub-agent stopped while this was put together asks nothing.
        if (req.signal?.aborted) return { allow: false };
        if (req.callId && this.blockIn(this.toolTurn.get(req.callId), req.callId)) this.patchBlock(req.callId, { status: "awaiting" });
        const asking = this.agentAsking(req);
        // A sub-agent's call: its row in that agent's view, which waits too.
        const subCall = asking && req.callId ? this.view.agents.find((a) => a.id === asking.id)?.blocks.find((b) => b.t === "tool" && b.id === req.callId) : undefined;
        const patchSubCall = (patch: Partial<ToolBlock>) => subCall && asking && this.op({ op: "agent.block.patch", id: asking.id, blockId: subCall.id, patch });
        if (asking) {
            it.agentId = asking.id;
            this.agentPatch(asking.id, { status: "waiting", activity: "Waiting for approval" });
            patchSubCall({ status: "awaiting" });
        }
        // Withdrawn when its sub-agent is stopped.
        const withdraw = () => this.settle(it.id, undefined);
        req.signal?.addEventListener("abort", withdraw, { once: true });
        if (req.background) this.backgroundAsks.add(it.id);
        const answer = await this.interact(it).finally(() => {
            req.signal?.removeEventListener("abort", withdraw);
            this.backgroundAsks.delete(it.id);
        });
        if (asking && this.view.agents.find((a) => a.id === asking.id)?.status === "waiting") this.agentPatch(asking.id, { status: "running", activity: req.title });
        const choice = answer?.kind === "permission" && !req.signal?.aborted ? answer.choice : "no";
        // Approved, it starts now: the time it shows running (a wait's countdown) doesn't count the time it waited for the answer.
        const after: Partial<ToolBlock> = req.signal?.aborted ? { status: "error", summary: "Interrupted" } : choice === "no" ? { status: "denied" } : { status: "running", startedAt: Date.now() };
        patchSubCall(after);
        if (req.signal?.aborted) return { allow: false };
        if (req.callId && this.blockIn(this.toolTurn.get(req.callId), req.callId)) this.patchBlock(req.callId, after);
        switch (choice) {
            case "yes":
                return { allow: true };
            case "session":
                return { allow: true, grant: true };
            case "always":
                return { allow: true, rules: suggestions, scope: tool.category === "read" || tool.category === "edit" ? "session" : "local" };
            case "session-edits":
                return { allow: true, setMode: "acceptEdits" };
            default: {
                const feedback = answer?.kind === "permission" ? answer.feedback?.trim() : undefined;
                return { allow: false, feedback: feedback || undefined, ...(answer ? {} : { unanswered: true }) };
            }
        }
    }

    private runningTool(name: string): string | undefined {
        const turn = this.turnId ? findTurn(this.view, this.turnId) : undefined;
        return [...(turn?.blocks ?? [])].reverse().find((b) => b.t === "tool" && b.name === name && b.status === "running")?.id;
    }

    /** How what MCP servers ask for (forms, sampling) reaches the user outside a tool call: @-mentions, prompts. */
    mcpAsker(): McpAsker {
        return {
            askQuestion: (q, opts, multi) => this.askQuestion(q, opts, multi),
            sample: this.sampler(),
            warn: (m) => this.notice(m, "warn"),
        };
    }

    private async askQuestion(question: string, options: { label: string; description?: string }[], multi: boolean, work?: AbortSignal): Promise<string[] | undefined> {
        const r = await this.askQuestionAttaching(question, options, multi, undefined, work);
        return r?.answers.length ? r.answers : undefined;
    }

    /** `as`: what's attached to the answer comes with it, so; without it, nothing can be. */
    private async askQuestionAttaching(question: string, options: { label: string; description?: string }[], multi: boolean, as?: AnswerAttach, work?: AbortSignal): Promise<{ answers: string[]; attached: AttachedPart[] } | undefined> {
        const id = this.newId();
        const waiting = () => {
            const p = this.pending.get(id);
            if (p?.interaction.kind !== "question") return;
            p.interaction = { ...p.interaction, nonblocking: false };
            this.setState({ interactions: this.pendingList() });
            this.setStatus("waiting");
        };
        work?.addEventListener("abort", waiting, { once: true });
        const toolId = work ? undefined : this.runningTool("AskUserQuestion");
        if (toolId) this.patchBlock(toolId, { status: "awaiting" });
        let attached: AttachedPart[] = [];
        const r = await this.interact(
            { kind: "question", id, ...(work && !work.aborted ? { nonblocking: true } : {}), toolId, question: redact(question), options: options.map((o) => ({ label: redact(o.label), description: o.description && redact(o.description) })), multi, ...(as ? { attach: true } : {}) },
            as,
            (parts) => (attached = parts),
        );
        work?.removeEventListener("abort", waiting);
        if (toolId) this.patchBlock(toolId, { status: "running" });
        const answers = r?.kind === "question" && Array.isArray(r.answers) ? r.answers.filter((a): a is string => typeof a === "string") : [];
        return answers.length || attached.length ? { answers, attached } : undefined;
    }

    /** The value goes straight back to the tool, which keeps it in the session's store: nothing here holds on to it. */
    private async requestSecret(name: string, purpose: string, signal: AbortSignal): Promise<string | undefined> {
        const toolId = this.runningTool("RequestSecret") ?? this.runningTool(`mcp__${MCP_SERVER_NAME}__request_secret`);
        if (toolId) this.patchBlock(toolId, { status: "awaiting" });
        const id = this.newId();
        const withdraw = () => this.settle(id, undefined);
        signal.addEventListener("abort", withdraw, { once: true });
        try {
            const r = await this.interact({ kind: "secret", id, toolId, name, purpose: redact(purpose) });
            return r?.kind === "secret" ? r.value : undefined;
        } finally {
            signal.removeEventListener("abort", withdraw);
            if (toolId) this.patchBlock(toolId, { status: "running" });
        }
    }

    /** Before something that spends money or can't be taken back: the card, whatever the mode. Withdrawn with the turn, it's a no. */
    private async confirm(req: ConfirmRequest, signal: AbortSignal): Promise<"yes" | "other" | "no"> {
        if (signal.aborted) return "no";
        const toolId = [...SERVER_TOOL_NAMES, ...SERVER_TOOL_NAMES.map((n) => `mcp__${MCP_SERVER_NAME}__${servedServerName(n)}`)].map((n) => this.runningTool(n)).find(Boolean);
        if (toolId) this.patchBlock(toolId, { status: "awaiting" });
        const id = this.newId();
        const withdraw = () => this.settle(id, undefined);
        signal.addEventListener("abort", withdraw, { once: true });
        try {
            const r = await this.interact({ kind: "confirm", id, toolId, title: redact(req.title), facts: req.facts?.map(([k, v]) => [redact(k), redact(v)]), commands: req.commands?.map(redact), yes: req.yes, other: req.other, no: req.no, danger: req.danger });
            return r?.kind === "confirm" ? r.choice : "no";
        } finally {
            signal.removeEventListener("abort", withdraw);
            if (toolId) this.patchBlock(toolId, { status: "running" });
        }
    }

    /** RequestSignIn: the card is the flow's, changed in place as the sign-in goes; this waits for what the model is told. */
    private async requestSignIn(req: SignInRequest, signal: AbortSignal): Promise<SignInAnswer> {
        // The call itself where it's known (two in one reply are two rows); an agent CLI's call comes without its id.
        const own = req.callId && this.blockIn(this.toolTurn.get(req.callId), req.callId) ? req.callId : undefined;
        const toolId = own ?? this.runningTool("RequestSignIn") ?? this.runningTool(`mcp__${MCP_SERVER_NAME}__request_sign_in`);
        // Its call waits on the user from when its own card is up (one it joins counts), not while Cavvy is still checking
        // whether it's signed in already: until then there's nothing for them to do.
        let over = false;
        try {
            return await this.signIns.request(req, signal, () => toolId && !over && this.patchBlock(toolId, { status: "awaiting" }));
        } finally {
            over = true;
            if (toolId) this.patchBlock(toolId, { status: "running" });
        }
    }

    /** Turns the user sent that have ended as they should, since the session was opened. */
    private turnsDone = 0;

    /** A sign-in one of Cavvy's own features needs for this session: the same card, with no tool call behind it. */
    askSignIn(req: SignInRequest, then?: (signedIn: boolean) => void): Promise<"signed-in" | "later" | "cannot"> {
        return this.signIns.ask(req, then);
    }

    /**
     * The turn stopped because something isn't signed in (the session's own CLI, gcloud for Vertex): its card, and
     * once it's signed in (there, or later) the agent is told to carry on. Where there's nothing to show, the way
     * to do it by hand is said after all. `unasked`: the turn ended as usual, but a command in it said something
     * isn't signed in and the agent didn't ask; nothing is shown for one the user has already put off.
     */
    private offerSignIn(out: { target: string; account: string; advice: string }, unasked = false) {
        const name = findRecipe(out.target, signInRecipes(this.settings().signIns))?.name ?? out.target;
        // Dismissed instead: nothing to carry on with, and the user knows.
        const why = unasked ? "Something you ran earlier needed it" : "A turn of yours stopped because it wasn't signed in";
        // A turn that has worked since: the user went on by themselves, and there's nothing left to carry on with.
        const worked = this.turnsDone;
        const carryOn = (signedIn: boolean) => signedIn && (unasked || this.turnsDone === worked) && this.toolState.wakes?.push({ source: "sign-in", key: `sign-in-carry:${out.target}`, label: `Signed in to ${name}`, text: `The user has now signed in to ${name}. ${why}: carry on with what they asked.` });
        void this.signIns.ask({ targets: [{ target: out.target }], account: out.account || undefined }, carryOn, { unlessListed: unasked }).then((r) => {
            if (this.closed) return;
            if (r === "signed-in") carryOn(true);
            else if (r === "cannot" && out.advice) this.notice(out.advice, "warn");
        });
    }

    /** What a sign-in card's "Open in terminal" types into the new terminal: the command it shows, for the user to run. */
    signInTyped(interactionId: string): string | undefined {
        return this.signIns.typed(interactionId);
    }

    /** The user came back to a sign-in they'd put off. */
    reopenSignIn(watchId: string, far = false) {
        if (!this.signIns.reopen(watchId, far)) throw new RpcError("That sign-in is no longer waiting.", "not_found");
    }

    private readonly signIns: SessionSignIns = new SessionSignIns({
        recipes: () => signInRecipes(this.settings().signIns),
        // Loaded with the first sign-in: what reaches a server isn't needed to start.
        machine: async (name, account) => (await import("../servers/sign-in-host")).signInMachine(name, { away: this.engine.away, account, signedIn: (recipe, acct) => (recipe.provider ? this.engine.cliSignedIn(recipe.provider, acct) : Promise.resolve()) }),
        newId: () => this.newId(),
        // On a server, the window is on the user's own machine: it brings a sign-in's port over.
        windowForwards: () => this.engine.away,
        wakes: () => this.toolState.wakes,
        watchers: () => this.toolState.watchers,
        save: (recipe) => {
            updateSettings("user", this.ws.cwd, (s) => { s.signIns = [...(Array.isArray(s.signIns) ? s.signIns : []).filter((r) => (r as { id?: unknown })?.id !== recipe.id), recipe]; });
            // Read again, so the next request in this session (or any other that's open) finds it.
            this.engine.reloadSettings();
        },
        cards: {
            show: (id, view) => {
                const had = this.pending.get(id);
                const interaction: Interaction = { ...view, kind: "signin", id, since: had?.interaction.since ?? Date.now() };
                if (had) {
                    had.interaction = interaction;
                    this.setState({ interactions: this.pendingList() });
                } else void this.interact(interaction);
            },
            hide: (id) => this.settle(id, undefined),
        },
    });

    forgetSecret(name: string) {
        if (!this.toolState.secrets?.forget(name)) throw new RpcError("This session doesn't hold a secret by that name.", "not_found");
    }

    private async approvePlan(plan: string): Promise<{ approved: boolean; mode?: PermissionMode; feedback?: string; handoff?: boolean; unanswered?: boolean }> {
        const toolId = this.runningTool("ExitPlanMode");
        if (toolId) this.patchBlock(toolId, { status: "awaiting" });
        const id = this.newId();
        // Kept in the session file, so it can still be saved or taken to a worktree once the card is gone.
        const stored = this.session.addPlan(toolId ?? id, plan);
        this.setState({ plan: this.planRef(stored) });
        const r = await this.interact({ kind: "plan", id, toolId, plan: stored.text });
        if (toolId) this.patchBlock(toolId, { status: "running" });
        if (this.handoffs.delete(id)) {
            // Stop the source turn for every backend, and return queued input to the
            // composer instead of dispatching it in the original working directory.
            this.abort?.abort();
            return { approved: false, feedback: r?.kind === "plan" ? r.feedback : undefined, handoff: true };
        }
        if (r?.kind !== "plan") return { approved: false, unanswered: true };
        return { approved: r.approved, mode: r.mode, feedback: r.feedback };
    }

    /** A plan that ended without its card (the user went on, or plan mode had ended) can be read, saved and carried out all the same. */
    private keepPlan(call: ToolCallPart) {
        const plan = call.name === "ExitPlanMode" ? (call.input as { plan?: unknown } | undefined)?.plan : undefined;
        if (typeof plan !== "string" || !plan.trim() || this.session.plans.some((p) => p.id === call.id)) return;
        this.setState({ plan: this.planRef(this.session.addPlan(call.id, plan)) });
    }

    private planRef(p: { id: string; text: string; at: number } | undefined): PlanRef | undefined {
        return p && { id: p.id, title: planName(p.text) || "Plan", at: p.at };
    }

    /** The plan presented last: one waiting on the card, else the last one recorded, else (older sessions) the last ExitPlanMode call. */
    private latestPlan(): { id: string; text: string; at: number; interactionId?: string } | undefined {
        const pending = [...this.pending.values()].map((p) => p.interaction).filter((i) => i.kind === "plan").at(-1);
        if (pending?.kind === "plan") return { id: pending.toolId ?? pending.id, text: pending.plan, at: Date.now(), interactionId: pending.id };
        const stored = this.session.plans.at(-1);
        if (stored) return stored;
        const digest = this.session.historyDigest;
        const last = digest ? digest.plan : lastPlanCall(this.session.messages);
        return last && { id: last.id, text: redact(last.text), at: 0 };
    }

    /**
     * A plan of this session's, by its id (the ExitPlanMode call's, or its request's), or the latest. The
     * redacted text the card showed; `interactionId` while it's still waiting for an answer.
     */
    planText(ref?: string): { id: string; text: string; interactionId?: string } | undefined {
        if (!ref) return this.latestPlan();
        for (const p of this.pending.values()) {
            const it = p.interaction;
            if (it.kind === "plan" && (it.toolId === ref || it.id === ref)) return { id: it.toolId ?? it.id, text: it.plan, interactionId: it.id };
        }
        const stored = this.session.plans.find((p) => p.id === ref);
        if (stored) return stored;
        const find = (messages: Message[]) => {
            for (const m of messages) {
                if (m.role !== "assistant") continue;
                const call = toolCallsOf(m).find((c) => c.id === ref && c.name === "ExitPlanMode" && typeof c.input?.plan === "string");
                if (call) return { id: call.id, text: redact(String(call.input.plan)) };
            }
            return undefined;
        };
        // From before a compaction, it's still in the transcript file.
        return find(this.session.messages) ?? readSegments(this.session.path).reduce<{ id: string; text: string } | undefined>((hit, seg) => hit ?? find(seg.messages), undefined);
    }

    /** Answer a waiting plan card without approving it: the plan is carried out elsewhere, so this turn stops, still in plan mode. */
    handOffPlan(interactionId: string, note: string): boolean {
        const p = this.pending.get(interactionId);
        if (p?.interaction.kind !== "plan") return false;
        this.handoffs.add(interactionId);
        this.settle(interactionId, { kind: "plan", approved: false, feedback: redact(note) });
        return true;
    }

    addPlanLink(link: PlanLink) {
        this.session.addPlanLink(link);
        this.setState({ planLinks: [...this.session.planLinks] });
    }

    // -----------------------------------------------------------------------
    // Suggested tasks (src/agent/suggestions.ts)

    /** Suggestions made since the turn started (startTurn), by id: the done notification's count. */
    private turnSuggested: string[] = [];
    /** SuggestTask's 3 a turn: how many in the turn shown now (a queued message the run takes up is a turn of its own). */
    private suggestCap = { turn: undefined as string | undefined, n: 0 };

    /** Pending suggestions: the sidebar's count. */
    get suggestedCount(): number {
        return pendingCount(this.session.suggestions.values());
    }

    private suggestTask(s: SuggestionInput, id: string): { ok: true } | { error: string } {
        // A session that runs tools for one on another machine has no card of its own to show.
        if (this.guestOf !== undefined) return { error: "Tasks can't be suggested from here. Mention the problem in your reply instead." };
        // Turned off since this agent was given the tool (a CLI keeps its list for the session).
        if (this.settings().suggestTasks === false) return { error: "The user has turned suggested tasks off. Mention the problem in your reply instead." };
        // The same call again (a retry): it's there already.
        const had = this.session.suggestions.get(id);
        if (had && had.state !== "withdrawn") return { ok: true };
        if (this.suggestCap.turn !== this.turnId) this.suggestCap = { turn: this.turnId, n: 0 };
        // This session's own, then what the other sessions in its repository have put to the user.
        const why = refusal(this.session.suggestions.values(), s.title, this.suggestCap.n) ?? knownRefusal(this.engine.suggestedIn(this.ws.cwd).filter((k) => k.session !== this.id), s.title);
        if (why) return { error: why };
        this.suggestCap.n++;
        this.turnSuggested.push(id);
        this.session.setSuggestion({ id, ...s, at: Date.now(), state: "pending", ...this.session.suggestionAt() });
        // Its agent made it: it has the call in front of it.
        this.toldSuggested.add(`${this.id}#${id}`);
        this.suggestionsChanged();
        return { ok: true };
    }

    private suggestionsChanged() {
        this.setState({ suggestions: shownSuggestions(this.session.suggestions.values()) });
        this.engine.suggestionsKept(this);
        this.engine.sessionChanged(this);
    }

    /**
     * What its agent knows is already suggested, as `session#id`: what it was told (tellSuggested) and what it made
     * itself. Emptied by a compaction, its CLI's own too, which takes both out of its context.
     */
    private toldSuggested = new Set<string>();

    /** Suggestions of `session`'s its agent already knows of, by another note (a started task's: engine.ts). */
    knowsSuggestions(session: string, ids: string[]) {
        for (const id of ids) this.toldSuggested.add(`${session}#${id}`);
    }

    /**
     * Before a prompt goes to its agent: what's already suggested in its repository that it doesn't know of, as a note
     * beside the prompt. The other sessions' (each once), and after a compaction or in a session opened again, its
     * own. Nothing to tell, nothing sent.
     */
    private tellSuggested() {
        // One that sorts them reads them all.
        if (this.session.meta.sorts) return;
        if (!this.agent || !this.toolState.suggest || this.guestOf !== undefined || this.settings().suggestTasks === false) return;
        // Its own are kept as they change; a session opened from its file says them again here (a compare, no write).
        this.engine.suggestionsKept(this);
        // Not the one this session was started to do.
        const own = this.session.meta.suggestedBy?.key;
        // As many as one note takes, the latest: the rest with the next prompt.
        const news = this.engine
            .suggestedIn(this.ws.cwd)
            .filter((k) => own !== `${k.session}#${k.id}` && !this.toldSuggested.has(`${k.session}#${k.id}`))
            .sort((a, b) => a.at - b.at)
            .slice(-SUGGEST_LIMITS.told);
        const note = knownNote(news, this.id);
        if (!note) return;
        for (const k of news) this.toldSuggested.add(`${k.session}#${k.id}`);
        this.agent.addReminder(note);
    }

    /** A window's action on a suggestion's card (session.suggestion): the suggestion as it is after it. */
    suggestionAction(suggestionId: string, a: SuggestionAction): SuggestionState {
        const r = this.session.suggestions.get(suggestionId);
        const next = suggestionAfter(r, a);
        if (next !== r) {
            this.session.setSuggestion(next);
            this.suggestionsChanged();
        }
        return shownSuggestions([next])[0]!;
    }

    /**
     * Opened again: a start left halfway (a window that claimed one and was gone before it said how it went) is
     * started where a session here took it (`startedHere`), and waits for the user again where none did.
     */
    settleStarting(startedHere: (key: string) => { sessionId: string; title: string; cwd: string } | "running" | undefined) {
        let changed = false;
        for (const r of [...this.session.suggestions.values()]) {
            // A fresh claim's start may still be under way: only one gone quiet is settled (as claim takes it over then).
            if (r.state !== "starting" || Date.now() - (r.claimedAt ?? 0) < SUGGEST_LIMITS.staleClaimMs) continue;
            const s = startedHere(`${this.id}#${r.id}`);
            // Still being made here: how it went is said when it's done.
            if (s === "running") continue;
            this.session.setSuggestion(s ? { ...r, state: "started", started: { ...s, at: Date.now() } } : { ...r, state: "pending" });
            changed = true;
        }
        if (changed) this.suggestionsChanged();
    }

    // -----------------------------------------------------------------------
    // Prompts

    /** `id`: what the agent knows the steer they make by (AgentHost.unsteered). */
    private drainQueued(record?: () => void, admit?: (text: string, attachments?: readonly AttachedPart[]) => Promise<Admitted>, id?: number): (string | Admitted)[] | Promise<Admitted[]> {
        // Messages to steer with; queued ones, held ones, commands, and those with images or files where the turn can't take them wait for their own turn.
        const steering = () => this.queued.filter((q) => q.mode === "steer" && !q.held && !q.sending && !this.waits(q));
        // An API model's request takes them all at once, attachments too.
        const provider = this.agent?.model.provider ?? this.model?.provider ?? "";
        if (getProvider(provider)?.kind !== "agent") {
            const take = steering();
            if (!take.length) return [];
            return admit ? this.admitQueued(take, admit, steering, record, id) : this.steerWith(take, record, id);
        }
        // An agent CLI's, in the queue's order: those with only words as they always have, up to one with attachments,
        // which goes alone once they've gone. Nothing passes one on its way (Queued.sending).
        const inOrder = () => {
            const out: Queued[] = [];
            for (const q of this.queued) {
                if (q.sending) break;
                if (q.mode !== "steer" || q.held || this.waits(q)) continue;
                if (q.attachments?.length) return out.length ? out : [q];
                out.push(q);
            }
            return out;
        };
        const take = inOrder();
        if (!take.length) return [];
        if (take[0]!.attachments?.length) return this.steerAttached(take[0]!, record, admit, id);
        return admit ? this.admitQueued(take, admit, inOrder, record, id) : this.steerWith(take, record, id);
    }

    /**
     * One with attachments steers alone, and only once what runs the turn has it (Admitted.transaction): until
     * then it stays in the queue (on disk too), marked as on its way so no other drain takes it. Taken out of the
     * queue and recorded when it's accepted; left there, attachments and all, if it's refused (Codex refused its
     * turn/steer, or the turn ended or stopped first), to go as a prompt of its own after the run (or back to the
     * composer, after an interrupt). Its hooks run first, as the others' do.
     */
    private async steerAttached(q: Queued, record?: () => void, admit?: (text: string, attachments?: readonly AttachedPart[]) => Promise<Admitted>, id?: number): Promise<Admitted[]> {
        q.sending = true;
        // Its hooks run once: a second try (refused the first time) goes on what they said then.
        const a: Admitted = q.admitted ? { text: q.text, admission: "go", ...q.admitted } : admit ? await admit(q.text, q.attachments) : { text: q.text, admission: "go" };
        if (admit && a.admission === "go") q.admitted = a.context ? { context: a.context } : {};
        if (a.admission !== "go" || !this.queued.includes(q) || q.held) {
            q.sending = undefined;
            // One a hook blocked goes back to the composer, to change or drop (the hook's warning says why).
            if (a.admission === "blocked" && this.queued.includes(q)) {
                this.queued = this.queued.filter((x) => x !== q);
                this.queueUpdated();
                this.engine.draft(this, q.text, q.attachments ?? []);
            }
            return [];
        }
        const tasks = this.engine.taggedTasks(this, q.text, true).map((t) => t.text);
        let open = true;
        const transaction = {
            accepted: () => {
                if (!open) return false;
                open = false;
                q.sending = undefined;
                // The session is being let go of: it stays queued (on disk), to go once it's reopened.
                if (this.closed) return false;
                this.steerWith([q], record, id);
                // What waited behind it can go now.
                if (this.queued.some((x) => x.mode === "steer" && !x.held && !this.waits(x))) queueMicrotask(() => this.agent?.queueChanged());
                return true;
            },
            refused: () => {
                open = false;
                q.sending = undefined;
            },
        };
        return [{ ...a, context: joined(a.context, ...tasks), attachments: q.attachments, transaction }];
    }

    /**
     * Their UserPromptSubmit hooks run while they stay in the queue (on disk too): an interrupt meanwhile hands
     * them back to the composer. One a hook blocks goes back to the composer now, to change or drop (the hook's
     * warning says why); the rest go.
     */
    private async admitQueued(take: Queued[], admit: (text: string, attachments?: readonly AttachedPart[]) => Promise<Admitted>, steering: () => Queued[], record?: () => void, id?: number): Promise<Admitted[]> {
        const blocked: Queued[] = [];
        const admitted = new Map<Queued, Admitted>();
        for (const q of take) {
            // With what's attached: its hooks read a long paste as what the user wrote, as a prompt's do.
            const a = await admit(q.text, q.attachments);
            if (a.admission === "stopped") return [];
            if (a.admission === "blocked") blocked.push(q);
            else admitted.set(q, a);
        }
        const back = blocked.filter((q) => this.queued.includes(q));
        if (back.length) {
            this.queued = this.queued.filter((q) => !back.includes(q));
            this.queueUpdated();
            this.engine.draft(this, back.map((q) => q.text).join("\n\n"), back.flatMap((q) => q.attachments ?? []));
        }
        // One the user took out or held meanwhile doesn't go.
        const still = steering();
        const go = take.filter((q) => admitted.has(q) && still.includes(q));
        // Each with what its own hooks added (two alike are still two), and what's attached to it.
        return this.steerWith(go, record, id).map((d, i) => {
            const a = admitted.get(go[i]!)!;
            return typeof d === "string" ? a : { ...a, ...d, context: joined(a.context, d.context) };
        });
    }

    /** Taken out of the queue to steer with: each one's text, or with what's attached, the text and that (its hooks ran already, or there are none). */
    private steerWith(take: Queued[], record?: () => void, id?: number): (string | Admitted)[] {
        if (!take.length) return [];
        this.queued = this.queued.filter((q) => !take.includes(q));
        this.queueUpdated();
        const attachments = take.flatMap((q) => q.attachments ?? []);
        // What the agent CLI said before them goes first, so their prompt's place in the session is where it lands.
        // An ACP one files its reply so far as a whole one to do that: the reply itself goes on.
        const streaming = this.replyStreaming;
        record?.();
        this.replyStreaming = streaming;
        const turn = this.drainedTurn(take.map((q) => q.text).filter((t) => t.trim()).join("\n\n"), attachments);
        if (id !== undefined) this.steeredTurns.set(id, { turnId: turn.id, messages: take });
        // Prepared as a sent prompt's are: the user hears what the model may not take (said in their turn).
        this.attachmentWarnings(attachments, (text, level) => this.notice(text, level));
        const tagged = take.map((q) => this.engine.taggedTasks(this, q.text, true));
        if (tagged.some((t) => t.length)) this.notice(`Attached ${tagged.flat().map((t) => `“${t.title}”`).join(", ")}`, "info");
        // An agent CLI's turn: one with attachments that waited for these (it goes alone, after them) can go next.
        if (getProvider(this.agent?.model.provider ?? this.model?.provider ?? "")?.kind === "agent" && this.queued.some((q) => q.attachments?.length && q.mode === "steer" && !q.held && !q.sending && !this.waits(q))) queueMicrotask(() => this.agent?.queueChanged());
        return take.map((q, i) => {
            const context = tagged[i]!.map((t) => t.text).join("\n\n");
            return q.attachments?.length || context ? { text: q.text, admission: "go" as const, ...(q.attachments?.length ? { attachments: q.attachments } : {}), ...(context ? { context } : {}) } : q.text;
        });
    }

    /**
     * The agent CLI is between its turns, waiting only on its background work (Claude Code's): nothing is
     * mid-step, so the first queued message goes now as a prompt of its own, whatever its mode, with what's
     * attached. Commands and `!commands` wait: the server runs them (a custom command expands, /compact
     * compacts), and only once the run is over. Held ones wait for the user.
     */
    private async drainWaiting(steps: { record(): void; admit(parts: UserContent[], display: string): Promise<Admission> }): Promise<{ parts: UserContent[]; display: string } | undefined> {
        const q = this.queued.find((x) => !x.held && !x.sending && !isCommand(x));
        if (!q) return undefined;
        // It stays in the queue (on disk too) while it's prepared and its hooks run: an interrupt meanwhile
        // hands it back to the composer as it is, attachments and place included.
        const signal = this.abort?.signal ?? new AbortController().signal;
        // Prepared as a sent prompt is (startTurn); what it uses and attaches is said in its turn, once it has one.
        const said: [string, "info" | "warn"][] = [];
        const parts = await this.preparePrompt(q.text, { attachments: q.attachments }, signal, (text, level) => void said.push([text, level]));
        const admitted = signal.aborted ? "stopped" : await steps.admit(parts, q.text);
        if (admitted === "stopped" || signal.aborted) return undefined;
        // The user took it out or held it meanwhile: it doesn't go, and the next one is tried, through its own hooks.
        if (q.held || !this.queued.includes(q)) return this.drainWaiting(steps);
        this.queued = this.queued.filter((x) => x !== q);
        this.queueUpdated();
        // A hook blocked it (the hook's warning says so): the turn that's waiting stays the one its output goes to.
        if (admitted === "blocked") return undefined;
        // What the CLI said before it goes first, so the prompt's place in the session is where it lands.
        steps.record();
        const turn = this.drainedTurn(q.text, q.attachments, true);
        const images = parts.filter((p): p is AttachedPart => p.type === "image");
        if (images.length) this.op({ op: "turn.patch", turnId: turn.id, patch: { prompt: { ...turn.prompt!, ...attachedPrompt(images) } } });
        for (const [text, level] of said) this.notice(text, level);
        return { parts, display: q.text };
    }

    /**
     * Drained messages start a turn in the UI: the open one ends, and this one shows `text` as its prompt,
     * with what's attached. `own`: a prompt of its own whatever came before it (never with tool results).
     */
    private drainedTurn(text: string, attachments?: AttachedPart[], own = false): Turn {
        // After tool calls they ride along with the results; otherwise they're a prompt of their own.
        const last = this.session.lastMessage;
        const steering = !own && last?.role === "assistant" && toolCallsOf(last).length > 0;
        this.closeOpen();
        const prev = this.turnId;
        if (prev) {
            const end = Date.now();
            this.op({ op: "turn.patch", turnId: prev, patch: { status: "done", endedAt: end, snapshotId: this.snapshotId() } });
            if (this.uiTurn) this.ui.write({ t: "turn", ...this.uiTurn, end, status: "done" });
            this.syncTurnAll(prev);
            this.stepsLogged.delete(prev);
        }
        this.turnSnapshotFloor = this.latestCheckpoint();
        const turn: Turn = { id: this.newId(), prompt: { text, ...attachedPrompt(attachments), ...(steering ? {} : { index: this.session.messageCount }), ...(own ? {} : { steered: true }) }, blocks: [], status: "running", startedAt: Date.now(), pos: { seg: this.segment, index: this.session.messageCount } };
        this.op({ op: "turn", turn });
        if (prev && this.backendTurns.has(prev)) this.backendTurns.set(turn.id, this.segment);
        this.turnId = turn.id;
        // Nothing is being written in the new turn: a reply's "Writing" would leave it blank.
        if (!this.replyStreaming && this.view.state.activity?.label === "Writing") this.activity("Working");
        // After a finished answer they start a turn of their own: the one before can be forked now. (Claude
        // Code and Codex take them in the middle of theirs, before its answer is recorded: it's still running.)
        if (!steering && last?.role === "assistant") this.runStart = this.session.messageCount;
        // Where it starts: its own prompt, or the tool results it rides along with.
        this.uiTurn = { seg: this.segment, index: this.session.messageCount, at: turn.startedAt! };
        this.ui.write({ t: "turn", ...this.uiTurn });
        this.worked(turn.startedAt!);
        this.engine.sessionChanged(this);
        return turn;
    }

    /**
     * Messages steered in that the agent CLI never took (AgentHost.unsteered; Esc withdrew them): their turns go, what
     * streamed under them back to the turn before (which ends as they did), and they go back to the composer, as
     * sent, after what's typed there; or to their place in the queue, when the CLI sends what waits after a stop (afterStop).
     * Those it hands back, by id: only those whose turns it still has.
     */
    private unsteered(steers: { id: number; texts: string[]; attachments: AttachedPart[] }[]): number[] {
        if (this.closed) return [];
        const back = new Set<number>();
        const again: Queued[] = [];
        const waits = this.afterStopRule(this.abort?.signal) !== undefined;
        for (const { id } of [...steers].reverse()) {
            const steered = this.steeredTurns.get(id);
            this.steeredTurns.delete(id);
            const at = this.view.turns.findIndex((t) => t.id === steered?.turnId);
            const turn = this.view.turns[at];
            const prev = this.view.turns.slice(0, Math.max(at, 0)).findLast((t) => !this.leaving.includes(t.id));
            if (!turn) continue;
            back.add(id);
            again.push(...steered!.messages);
            if (prev) {
                for (const b of [...turn.blocks]) {
                    if (waits) this.op({ op: "block.remove", turnId: turn.id, blockId: b.id });
                    this.op({ op: "block", turnId: prev.id, block: b });
                }
                for (const m of [this.toolTurn, this.responseTurn]) for (const [k, v] of m) if (v === turn.id) m.set(k, prev.id);
                // Messages from other sessions shown in it go with its blocks: a withdrawal finds them where they are now.
                for (const [k, v] of this.peerBlocks) if (v.turnId === turn.id) this.peerBlocks.set(k, { ...v, turnId: prev.id });
                for (const a of this.view.agents) if (a.turnId === turn.id) this.op({ op: "agent.patch", id: a.id, patch: { turnId: prev.id } });
                this.op({ op: "turn.patch", turnId: prev.id, patch: { status: turn.status, endedAt: turn.endedAt } });
            }
            // It stays in sight until the message it goes on as takes its place, or it's back in the message box (runQueued).
            if (waits) this.leaving.push(turn.id);
            else this.op({ op: "turn.remove", turnId: turn.id });
            const rec = prev?.pos && prev.startedAt !== undefined ? { seg: prev.pos.seg, index: prev.pos.index, at: prev.startedAt } : undefined;
            if (this.turnId === turn.id) {
                this.turnId = prev?.id;
                this.uiTurn = rec;
            }
        }
        const given = steers.filter((s) => back.has(s.id));
        if (given.length && waits) {
            // They go (or come back) with what else waits, in the order they were sent, once the turn has stopped.
            for (const q of again) {
                q.steer = true;
                const next = this.queued.findIndex((x) => x.id > q.id);
                this.queued.splice(next < 0 ? this.queued.length : next, 0, q);
            }
            this.queueUpdated();
        } else if (given.length) this.engine.draft(this, given.flatMap((s) => s.texts).filter((t) => t.trim()).join("\n\n"), given.flatMap((s) => s.attachments), true);
        return given.map((s) => s.id);
    }

    /** Messages sent with a mark of their sender's (session.send's `once`), the latest of them, and what was answered. */
    private marks = new Map<string, Promise<{ queued: boolean }>>();
    /** Some were let go of: one that isn't here may have come. */
    marksLost = false;
    /** What a message with this mark was answered, if one came. */
    had(mark: string): Promise<{ queued: boolean }> | undefined {
        return this.marks.get(mark);
    }
    /** `send`, remembered under its mark. One that was refused can come again. */
    once(mark: string, send: () => Promise<{ queued: boolean }>): Promise<{ queued: boolean }> {
        const run = send();
        this.marks.set(mark, run);
        if (this.marks.size > 200) (this.marks.delete(this.marks.keys().next().value!), this.marksLost = true);
        run.catch(() => this.marks.delete(mark));
        return run;
    }
    /** The conversation went on since the turn `after`, or waits for an answer. */
    private movedOn(after: { id: string; at?: number } | null): boolean {
        const last = this.view.turns.at(-1);
        return this.view.state.interactions.length > 0 || (after ? !last || (last.id !== after.id && last.startedAt !== after.at) : last !== undefined);
    }

    /**
     * A message from the GUI: a prompt, a slash command, or `!command`. Queued while busy: to steer
     * the running turn with or to wait for its end (`mode`, else the followUpBehavior setting).
     */
    async send(text: string, attachments?: AttachedPart[], literal = false, mode?: FollowUp, after?: { id: string; at?: number } | null): Promise<{ queued: boolean }> {
        // A side chat takes no commands: what's written is asked as it is, from /btw too.
        if (this.side) literal = true;
        // Another switch can start while it waits for one.
        while (this.switching) await this.switching.catch(() => undefined);
        // (After that wait: another message may have been taken over it.)
        if (after !== undefined && this.movedOn(after)) throw new RpcError("The conversation went on since.", "moved");
        this.checkCommitting();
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
        if (goal && this.nativeGoals()) {
            if (attachments?.length && parseGoalCommand(goal[1] ?? "").kind !== "set") throw new RpcError("Only /goal <condition> takes attachments.");
            if (this.nativeGoalCommand(trimmed, goal[1] ?? "")) return { queued: false };
        } else if (goal && !(this.busy && parseGoalCommand(goal[1] ?? "").kind === "set")) {
            await this.goalCommand(goal[1] ?? "", attachments);
            return { queued: false };
        }
        // /btw asks in the side chat, at once, even mid-turn: nothing of it comes here. Without a question, there's
        // nothing to open one with: a window shows the side chat's tab, which asks for one.
        const btw = literal || this.side ? undefined : trimmed.match(/^\/btw(?:\s+([\s\S]*))?$/i);
        if (btw) {
            if (btw[1]?.trim()) await this.engine.openSideChat(this, btw[1]);
            return { queued: false };
        }
        if (this.busy) {
            const q: Queued = { id: ++this.queueSeq, text, attachments, literal: literal || undefined, mode: mode ?? followUpDefault(this.settings().followUpBehavior) };
            this.queued.push(q);
            this.queueUpdated();
            if (q.mode === "steer" && !this.waits(q)) {
                this.toolState.wakes?.resume();
                this.agent?.queueChanged();
            }
            // Back before an idle compaction is done: it stops, and this runs on the cache that's still warm.
            if (this.idleCompacting) this.abort?.abort();
            return { queued: true };
        }
        const message = { text, attachments, literal: literal || undefined };
        const gone = this.runsHere(message) ? undefined : this.needsAccount();
        if (gone) {
            this.holdForAccount(gone, message);
            return { queued: true };
        }
        void this.dispatch(text, attachments, literal).catch((e) => this.notice(redact((e as Error).message), "error"));
        return { queued: false };
    }

    /** A PDF the session's model can't read is refused before it's sent. */
    private checkPdfs(attachments: AttachedPart[] | undefined) {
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
    private async dispatch(text: string, attachments?: AttachedPart[], literal = false, admitted?: { context?: string }) {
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
            if (cmd === "goal") return this.nativeGoals() ? this.startTurn(trimmed, { display: trimmed, kind: "command", attachments }) : this.goalCommand(args, attachments);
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
            this.setStatus(this.pending.size ? "waiting" : "idle");
        }
        if (!r) {
            // The message goes back to the composer, as an interrupted one does, with what was queued after it.
            const back = [{ text: display, attachments }, ...this.queued];
            this.queued = [];
            if (back.length > 1) this.queueUpdated();
            this.engine.draft(this, back.map((q) => q.text).filter((t) => t.trim()).join("\n\n"), back.flatMap((q) => q.attachments ?? []));
            return;
        }
        // What the server wrote isn't the user's: only the arguments they typed attach files or resources.
        return this.startTurn(r.text, { display, kind: "command", attachments: [...(attachments ?? []), ...r.images], mentionsIn: args });
    }

    /** `about`: what to name the session after, when the text sent isn't the best guide (a skill's instructions). */
    /** `mentionsIn`: the part of `text` the user wrote, whose @mentions attach files and MCP resources (a skill's or an MCP prompt's text is sent as written). */
    /** `goal`: a turn the goal started (src/agent/goal.ts). */
    /** `adopt`: a wake turn its agent CLI started by itself (AgentHost.wake): nothing is sent, the turn takes its events. */
    async startTurn(text: string, opts: { display?: string; kind?: "prompt" | "command" | "wake"; attachments?: AttachedPart[]; about?: string; mentionsIn?: string; wakes?: Wake[]; goal?: boolean; adopt?: BackendWake; admitted?: { context?: string }; from?: { id: string; title: string }; /** How this prompt's run ended, said before what's queued runs; kept: whether the prompt was stored. True back: the prompt went back to its composer, so its turn comes off the transcript once it ends (as reopening the session would have it), what it said kept with the session. */ ran?: (reason: TurnEndReason, kept: boolean) => boolean | void; /** Its UserPromptSubmit hooks decided (RunOptions.admission). */ admission?: (blocked?: string) => void } = {}) {
        // The user's own turn overtakes a pending goal check, and a paused goal picks up after it. A scheduled prompt
        // leaves a paused goal paused; the resume after a usage limit is the exception, as in Claude Code.
        // A watch's events don't either: they aren't the user's.
        if (!opts.goal && opts.kind !== "wake" && (!this.scheduledLabel || this.scheduledResume)) this.goal.userTurn();
        // This turn's end decides for the goal.
        this.goalOwed = undefined;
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
        const gone = opts.adopt ? undefined : this.needsAccount();
        if (gone) {
            if (opts.wakes) return void this.toolState.wakes?.requeue(opts.wakes);
            if (!opts.goal && !this.scheduledLabel && opts.kind !== "wake") return this.holdForAccount(gone, { text: opts.display ?? text, attachments: opts.attachments });
            return this.notice(removedAccountNote(getProvider(gone.provider)?.name ?? gone.provider, gone.id, false), "warn");
        }
        this.checkCommitting();
        const agent = this.agent;
        this.busy = true;
        // A CLI's goal shows as waiting for the user while no turn runs: a turn starting (the goal's next, Codex's
        // own, adopted here) makes it active again (#431). The goal's own events may not come until the turn ends.
        if (this.nativeGoal) this.goalChanged();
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
        this.turnSuggested = [];
        this.worked(this.turnStartedAt);
        const display = opts.display ?? text;
        const index = this.session.messageCount;
        this.turnSnapshotFloor = this.latestCheckpoint();
        // No imagesKey yet: @mentioned images join the prompt's own once mentions are expanded below.
        const attached = attachedPrompt(opts.attachments, false);
        // One the CLI has, as far as it's known: a schedule's "/tmp is full" is words (and so is one sent as words: asWords).
        const cliCommand = (opts.kind ?? "prompt") === "prompt" && isAgentBackend(this.client) && slashCommand(text) !== undefined && !this.unknownCommand(text);
        const turn: Turn = {
            id: this.newId(),
            prompt: { text: display, ...attached, ...(opts.kind === "command" || cliCommand ? { command: true } : {}), ...(scheduled ? { scheduled } : {}), ...(opts.kind === "wake" ? { wake: true, ...(opts.adopt ? { background: true as const } : {}) } : { index }), ...(opts.from ? { from: opts.from } : {}) },
            blocks: [],
            status: "running",
            startedAt: this.turnStartedAt,
            pos: { seg: this.segment, index },
        };
        this.op({ op: "turn", turn });
        this.turnId = turn.id;
        this.runStart = index;
        this.pendingPrompt = { seg: this.segment, index };
        if (this.backendModel()) this.backendTurns.set(turn.id, this.segment);
        this.responseBlocks = [];
        this.responseTurn.clear();
        this.uiTurn = { seg: this.segment, index, at: this.turnStartedAt };
        this.ui.write({ t: "turn", ...this.uiTurn });
        this.engine.turnRunning(this, true);
        // The mode and effort it's sent with, once the session is going to be on disk.
        if (this.ui.state.mode !== this.mode || this.ui.state.effort !== this.effort) this.recordState({ force: true });
        this.setState({ busy: true, status: "running", activity: { label: "Thinking", since: this.turnStartedAt } });
        this.engine.sessionChanged(this);
        // The prompt's bubble goes out now, not with the next batch: the user is waiting to see it.
        this.flush();
        // A command's own text says more than "/init"; a greeting says nothing, so a later prompt names it.
        // A goal's turns are about its condition, not the instructions around it.
        const about = opts.about ?? (opts.goal ? (this.goal.condition ?? display) : reviewGist(opts.kind === "command" ? text : display));
        if (opts.kind !== "wake" && !this.session.title && !this.titleAsked && this.titleTries < TITLE_TRIES && titleWorthy(about)) void this.generateTitle(about);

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
                this.pendingPrompt = { seg: this.segment, index, attachments: images };
                // Kept beside the session as it's sent: shown again (promptImages), they're read from there.
                if (images.length) this.keepToolImages(images as ImagePart[]);
                if (images.length) this.op({ op: "turn.patch", turnId: turn.id, patch: { prompt: { ...turn.prompt!, ...attachedPrompt(images) } } });
                const before = this.session.messageCount;
                // The user's own prompt, sent now (not an event's, nor a turn its CLI began by itself).
                if (opts.kind !== "wake" && !opts.adopt) this.tellSuggested();
                reason = await agent.run(parts, { signal: ac.signal, display, kind: opts.kind, cliCommand, ...(opts.adopt ? { adopt: opts.adopt } : {}), admitted: opts.admitted, ...(opts.from ? { from: opts.from } : {}), ...(opts.admission ? { admission: opts.admission } : {}) });
                this.notStopped(agent);
                withdraw = opts.ran?.(reason, this.session.messageCount > before) === true;
            }
        } catch (e) {
            const message = `Unexpected error: ${redact((e as Error).message)}`;
            this.session.recordNotice("error", message);
            this.notice(message, "error");
            reason = "error";
            this.endTurn("error");
        } finally {
            this.busy = false;
            this.abort = undefined;
            this.runStart = undefined;
            this.pendingPrompt = undefined;
            agent.placeAsked();
            this.cancelInteractions({ keepDelegated: true, keepBackground: true });
            this.closeOpen();
            this.turnId = undefined;
            // Nothing the run steered in comes back once it's over (AgentHost.unsteered).
            this.steeredTurns.clear();
            this.setState({ busy: false, filesChanged: this.filesChanged(), activity: undefined, persisted: existsSync(this.session.path), todos: this.toolState.todos.map((t) => ({ ...t })) });
            // The turn's closing snapshot comes a moment later: what it found changed counts then.
            void TurnSnapshots.for(this.session, this.ws.cwd)?.settled().then(() => {
                const filesChanged = this.filesChanged();
                if (filesChanged !== this.view?.state.filesChanged) this.setState({ filesChanged });
                // Where its changes were: the header names that worktree when it's not the session's own folder.
                this.showWorkingIn(this.workingIn);
            });
            this.setStatus(reason === "error" ? "error" : this.pending.size ? "waiting" : "idle");
            // A CLI's goal shows as waiting for the user once its turn is over.
            if (this.nativeGoal) this.goalChanged();
            this.flush();
            this.engine.sessionChanged(this);
            settled();
        }
        if (withdraw && !this.closed) this.withdrawTurn(turn.id);
        const elapsed = Date.now() - this.turnStartedAt;
        const notify = () => {
            if (reason && reason !== "aborted" && (reason === "error" || elapsed >= notifyAfterMs(this.settings()))) {
                // What it suggested this turn and still waits for the user, said with it.
                const suggested = this.turnSuggested.filter((id) => this.session.suggestions.get(id)?.state === "pending").length;
                const also = suggested ? ` · suggested ${suggested} task${suggested === 1 ? "" : "s"}` : "";
                this.engine.notify(this, reason === "error" ? "error" : "done", reason === "error" ? `Stopped with an error${also}` : `Finished in ${turnDuration(elapsed)}${also}`);
            }
        };
        // While a goal keeps going its turns don't each notify: the goal says when it stops (GoalHost.alert).
        if (!(this.goal.active && this.goal.view()?.state !== "paused")) notify();
        if (reason === "done" && opts.kind !== "wake") this.turnsDone++;
        if (reason && !this.closed) this.schedules.turnEnded(reason, agent.limitStop);
        if (reason === "error" && agent.signedOutStop && !this.closed) this.offerSignIn(agent.signedOutStop);
        // A command in the turn said something isn't signed in, and the agent didn't ask: the user is asked all the same.
        else if (reason === "done" && agent.signedOutUnasked && !this.closed) this.offerSignIn({ target: agent.signedOutUnasked.target, account: "", advice: "" }, true);
        const queued = Boolean(this.nextQueued());
        if (ac.signal.aborted) void this.goal.afterTurn("aborted", index, Boolean(opts.goal));
        // What was queued goes first. If none of it is a turn (a !command, /compact), the goal takes this turn's end after it.
        else if (queued && reason) this.goalOwed = { reason, from: index, goal: Boolean(opts.goal), startedAt: this.turnStartedAt };
        await this.runQueued(ac.signal.aborted, ac.signal);
        // Nothing the user sent is waiting: the goal decides whether another turn starts.
        if (!ac.signal.aborted && !queued && reason && !this.closed) await this.goal.afterTurn(reason, index, Boolean(opts.goal), this.turnStartedAt);
        this.schedules.poke();
        // Nothing followed it: from here the conversation is idle.
        if (!this.busy && !this.closed) this.idleCompact.arm();
        return reason;
    }

    /**
     * A prompt as it's sent: $names bring their skills, @mentions attach files and MCP resources (not a wake's:
     * it quotes outside text), then what was attached to it. The user is told what was used and attached.
     */
    private async preparePrompt(text: string, opts: { kind?: "prompt" | "command" | "wake"; attachments?: AttachedPart[]; mentionsIn?: string }, signal: AbortSignal, say: (text: string, level: "info" | "warn") => void = (t, l) => this.notice(t, l)): Promise<UserContent[]> {
        const roots = [this.ws.cwd, ...(this.settings().permissions?.additionalDirectories ?? [])];
        // $name brings that skill's instructions along; the transcript keeps what was typed.
        const skills = opts.kind === "command" || opts.kind === "wake" ? [] : skillMentions(text, this.ws.skills);
        // A wake quotes outside text (PR comments): its @words are not files or MCP resources to attach.
        const scan = opts.kind === "wake" ? "" : (opts.mentionsIn ?? text);
        const { parts, attached, notices } = opts.kind === "wake" ? { parts: [{ type: "text" as const, text }], attached: [], notices: [] } : await expandMentions(scan, this.toolState, roots, this.checker);
        // Claude Code and Codex are sent the $name, and load the skill themselves.
        parts[0] = { type: "text", text: skills.length && !cliRunsSkills(this.agent?.model.provider) ? withSkills(text, skills) : text };
        if (skills.length) say(`Using ${skills.length === 1 ? "skill" : "skills"} ${skills.map((s) => s.name).join(", ")}`, "info");
        const tagged = this.engine.taggedTasks(this, scan);
        for (const t of tagged) parts.push({ type: "text", text: t.text }), attached.push(`“${t.title}”`);
        const res = await expandMcpMentions(scan, this.ws.mcp, this.mcpAsker(), signal);
        parts.push(...res.parts);
        attached.push(...res.attached);
        notices.push(...res.notices);
        for (const n of notices) say(n, "warn");
        if (attached.length) say(`Attached ${attached.join(", ")}`, "info");
        if (opts.attachments?.length) {
            this.attachmentWarnings(opts.attachments, say);
            parts.push(...opts.attachments);
        }
        return parts;
    }

    /** What the session's model may not take of what's attached to a prompt, or to a message steering a turn. */
    private attachmentWarnings(attachments: readonly AttachedPart[], say: (text: string, level: "info" | "warn") => void) {
        if (this.model?.supportsImages === false && attachments.some((a) => a.type === "image")) say(`${this.model.name ?? this.model.id} can't read images: it's told one was attached, not what's in it.`, "warn");
        // Checked when it was sent; the model may have changed while it waited in the queue.
        if (this.model && !readsPdf(this.model) && attachments.some((a) => a.type === "file" && a.kind === "pdf")) say(`${this.model.name ?? this.model.id} can't read PDFs: it's told one was attached, not what's in it.`, "warn");
    }

    /** The queue ran dry without starting a turn: the goal goes on from the turn that ended before it (or pauses, if it was stopped). */
    private async settleGoal(aborted: boolean) {
        const owed = this.goalOwed;
        if (!owed || this.busy || (this.nextQueued() && !aborted) || this.closed) return;
        this.goalOwed = undefined;
        if (aborted) return this.goal.afterTurn("aborted", owed.from, owed.goal);
        await this.goal.afterTurn(owed.reason, owed.from, owed.goal, owed.startedAt);
    }

    /** /schedules in the GUI: the composer shows them too, with buttons. */
    private scheduleList(): string {
        const jobs = this.schedules.scheduler.list();
        if (!jobs.length) return NO_SCHEDULES;
        return ["Schedules (pause, run or delete them above the message box):", ...jobs.map((j) => `• ${jobLine(j)}`)].join("\n");
    }

    /**
     * What the messages waiting do once `signal`'s turn has stopped: as the session's CLI does in its own app
     * (CliCapabilities.afterStop), when the user stopped it. Undefined: they go back to the message box.
     */
    private afterStopRule(signal: AbortSignal | undefined) {
        return signal !== undefined && signal === this.userStop?.signal ? agentCli(this.agent?.model.provider ?? "")?.caps.afterStop : undefined;
    }

    /** Its CLI didn't answer the user's stop in time: it may still be at it, so nothing that waits goes to it. */
    private notStopped(agent: Agent) {
        if (agent.stopUnanswered && this.userStop) this.userStop.back = true;
    }

    /** The messages next in the queue that go to the model, up to a command, as one message. */
    private joinQueued() {
        const first = this.queued.filter((q) => !q.held);
        const end = first.findIndex(isCommand);
        const join = end < 0 ? first : first.slice(0, end);
        if (join.length < 2) return;
        const attachments = join.flatMap((q) => q.attachments ?? []);
        const one: Queued = { id: join[0]!.id, text: join.map((q) => q.text).filter((t) => t.trim()).join("\n\n"), attachments: attachments.length ? attachments : undefined, literal: true, mode: "queue" };
        this.queued = this.queued.flatMap((q) => (q === join[0] ? [one] : join.includes(q) ? [] : [q]));
        this.queueUpdated();
    }

    /** After a turn, a `!command` or a compaction (`signal`: its own): the next message sent meanwhile; after a stop, what afterStopRule says. */
    private async runQueued(aborted: boolean, signal?: AbortSignal): Promise<void> {
        if (this.closed) return;
        if (aborted) {
            const rule = this.userStop?.back ? undefined : this.afterStopRule(signal);
            this.userStop = undefined;
            for (const turnId of this.leaving.splice(0)) this.op({ op: "turn.remove", turnId });
            if (!rule) this.returnQueued();
            // The run is over: nothing is on its way into it any more, nor still shown in it.
            // What was to join it waits its turn like the rest, a prompt of its own: its hooks see it as it's sent then, @mentions and all.
            for (const q of this.queued) {
                q.sending = q.steer = q.admitted = undefined;
                q.mode = "queue";
            }
            if (rule === "together") this.joinQueued();
            await this.settleGoal(true);
            // The /goal clear or pause that stopped the turn: now the CLI gets it.
            const after = this.afterStop;
            this.afterStop = undefined;
            if (after) await this.dispatch(after).catch((e) => this.notice(redact((e as Error).message), "error"));
            if (!rule || !this.nextQueued()) {
                // A turn its agent CLI started by itself runs whatever the user stopped: it's taken now.
                if (this.adopts.length) this.wake();
                return;
            }
            // Something sent meanwhile runs: what waits goes after it.
            if (this.busy || this.closed) return;
            // What the user sent goes on, and so do the events a watch held at the stop.
            this.toolState.wakes?.resume();
        }
        const next = this.nextQueued();
        // Nothing the user sent is waiting: the goal decides whether another turn starts; then events a watch raised meanwhile can have theirs.
        if (!next) {
            await this.settleGoal(false);
            if (this.adopts.length) return this.wake();
            return this.toolState.wakes?.poke();
        }
        // The session's CLI account was removed meanwhile (#410): it waits for one, with what's behind it.
        const gone = this.runsHere(next) ? undefined : this.needsAccount();
        if (gone) {
            this.holdForAccount(gone);
            return this.settleGoal(false);
        }
        // No model any more (its only key was removed): what waits goes back to the message box, as nothing can take it.
        if (!this.agent && !isCommand(next)) {
            await this.ready.catch(() => undefined);
            if (this.closed || this.busy) return;
            if (!this.agent) {
                this.returnQueued();
                this.notice(NO_MODEL, "error");
                return this.settleGoal(false);
            }
        }
        this.queued = this.queued.filter((q) => q !== next);
        this.queueUpdated();
        const taken = ++this.queueTaken;
        await this.dispatch(next.text, next.attachments, next.literal, next.admitted).catch((e) => this.notice(redact((e as Error).message), "error"));
        // A command that started no turn (/schedules, a /compact that couldn't run): what's behind it goes on, unless
        // something has taken one since (a turn's or a compaction's end): that goes on itself.
        if (isCommand(next) && taken === this.queueTaken && !this.busy && this.nextQueued()) return this.runQueued(false);
        // Something that failed before it could hand on to the queue.
        await this.settleGoal(false);
    }

    /** After an interrupt, unsent messages go back to the input box instead of running. */
    private returnQueued() {
        if (!this.queued.length) return;
        const text = this.queued.map((q) => q.text).filter((t) => t.trim()).join("\n\n");
        this.engine.draft(this, text, this.queued.flatMap((q) => q.attachments ?? []));
        this.queued = [];
        this.queueUpdated();
    }

    /** What runs when the turn ends: the first message that isn't held. */
    nextQueued(): Queued | undefined {
        return this.queued.find((q) => !q.held && !q.sending);
    }

    private queueState() {
        // One that goes on after a stop is still shown in the conversation (leaving).
        const queued = this.queued.filter((q) => !q.steer);
        return {
            queued: queued.map((q) => q.text),
            queueIds: queued.map((q) => q.id),
            queuedAttached: queued.map((q) => attachedLabel(q.attachments)),
            queuedModes: queued.map((q): QueuedMode => (q.held ? "held" : this.waits(q) ? "turn" : q.mode)),
            queuedWhy: queued.map((q) => (q.account ? this.heldWhy(q) : (this.waits(q) ?? ""))),
            // Messages wait for an account for the session's CLI (#410): the GUI asks for one.
            // Until one is picked: the account may be back (added again under its id), and picking it sends them.
            accountNeeded: this.queued.find((q) => q.account && q.account === this.model?.provider)?.account,
        };
    }

    /** Shown, and saved beside the transcript so a restart doesn't lose it. */
    private queueUpdated() {
        this.setState(this.queueState());
        if (this.session.persisted) saveQueue(this.session.path, this.id, this.queued.map(({ text, mode, attachments, literal, account }) => ({ text, mode, attachments, literal, ...(account ? { account } : {}) })));
    }

    /**
     * "Send now": a queued message steers the running turn instead of waiting
     * for its end; one held since a restart runs now (or, while a turn runs,
     * steers it or waits for it). False when it isn't in the queue any more.
     */
    sendQueuedNow(queueId: number): { sent: boolean; started?: boolean } | Promise<{ sent: boolean; started?: boolean }> {
        // After a model switch, as send() waits for one.
        if (this.switching) return this.switching.catch(() => undefined).then(() => this.sendQueuedNow(queueId));
        const q = this.queued.find((x) => x.id === queueId);
        if (!q) return { sent: false };
        if (!this.busy) {
            // What send() checks, before it leaves the queue: a refused one stays there.
            this.checkCommitting();
            if (this.closed) throw new Error("This session was closed.");
            this.checkPdfs(q.attachments);
            // The session's CLI account was removed (#410): it stays, held for one, and the user is told why.
            const gone = this.runsHere(q) ? undefined : this.needsAccount();
            if (gone) {
                // One held since a restart too: the user sent it, so it goes once they pick an account.
                Object.assign(q, { held: true, account: gone.provider });
                this.holdForAccount(gone, undefined, false);
                throw new RpcError(removedAccountNote(getProvider(gone.provider)?.name ?? gone.provider, gone.id), "account_removed");
            }
            this.queued = this.queued.filter((x) => x !== q);
            this.queueUpdated();
            void this.dispatch(q.text, q.attachments, q.literal, q.admitted).catch((e) => this.notice(redact((e as Error).message), "error"));
            return { sent: true, started: true };
        }
        const why = this.waits(q);
        if (why) {
            if (!q.held) throw new RpcError(why, "not_steerable");
            q.held = undefined;
            this.queueUpdated();
            return { sent: true };
        }
        q.held = undefined;
        q.mode = "steer";
        this.queueUpdated();
        this.agent?.queueChanged();
        return { sent: true };
    }

    /** Move a queued message to position `to` (0 is next). False when it isn't in the queue any more. */
    moveQueued(queueId: number, to: number): boolean {
        const i = this.queued.findIndex((q) => q.id === queueId);
        if (i < 0) return false;
        const [q] = this.queued.splice(i, 1);
        this.queued.splice(Math.max(0, Math.min(this.queued.length, Math.trunc(to))), 0, q!);
        this.queueUpdated();
        return true;
    }

    /** Out of the queue, by its id (a message the queue has moved past isn't there any more). */
    dequeue(queueId: number): Queued | undefined {
        const i = this.queued.findIndex((q) => q.id === queueId);
        if (i < 0) return undefined;
        // On its way into the turn: whether it goes is the CLI's to say, in a moment (taken out then, or left here).
        if (this.queued[i]!.sending) throw new RpcError("This message is going into the running turn right now. Edit or remove it once it has gone in, or comes back.", "sending");
        const [q] = this.queued.splice(i, 1);
        this.queueUpdated();
        return q;
    }

    /** Events a tool asked to be woken for (a watched PR): a turn of their own when nothing else is going on. */
    private wake() {
        // Looked at again later: the turns a CLI started itself (adopts) are looked for here, not in the
        // WakeQueue, whose poke does nothing without events of its own.
        const again = () => (this.adopts.length ? this.wake() : this.toolState.wakes?.poke());
        // An idle compaction stops: the wake runs on the cache that's still warm, not after a summary nobody asked for.
        if (this.idleCompacting) return void this.yieldIdleCompaction().then(again);
        // Busy or with messages queued, the turn's end looks again (runQueued). Messages held back (after a stop or
        // a restart) don't hold up a CLI's own turn: it's running already, whatever the user sends next.
        if (this.closed || this.busy || (this.adopts.length ? this.nextQueued() : this.queued.length)) return;
        // The session's CLI account was removed (#410): nothing runs until the user picks another (releaseForAccount looks again).
        if (this.needsAccount()) return;
        // A model switch, a commit, the agent still starting, a goal between its turns (it goes first, as with
        // scheduled prompts; wakes join its turns): look again in a moment.
        if (this.switching || this.commitDone || !this.agent || this.goal.pending()) {
            const t = setTimeout(again, 1000);
            t.unref?.();
            return;
        }
        // A turn an agent CLI started by itself goes first: it's running already, its events held until it's taken.
        const adopt = this.adopts.shift();
        if (adopt) {
            const label = adopt.label?.trim() || `${getProvider(adopt.provider)?.name ?? adopt.provider} reported back`;
            void this.startTurn(label, { display: label, kind: "wake", adopt }).catch((e) => this.notice(redact((e as Error).message), "error"));
            return;
        }
        // Stopped at the usage limit until it resets: they go with the resume, or with the user's message if that's first.
        if (this.schedules.resuming) return;
        const wakes = this.toolState.wakes!.takeForTurn();
        if (!wakes.length) return;
        // Messages from one other session: shown as it wrote them, as from it.
        const sender = wakesFrom(wakes);
        // Shown as said, keys redacted, as a message that joins a turn is.
        const from = sender && { id: sender.id, title: redact(sender.title) };
        const display = from ? redact(wakes.map((w) => w.message ?? w.label).join("\n\n")) : wakeDisplay(wakes);
        void this.startTurn(formatWakes(wakes), { display, kind: "wake", wakes, ...(from ? { from } : {}) }).catch((e) => this.notice(redact((e as Error).message), "error"));
    }

    /** Turns agent CLIs started by themselves, waiting for the session to be free to adopt them (wake). */
    private adopts: BackendWake[] = [];

    /** Where each message from another session that joined a turn is shown (by its key), so it can be taken back. */
    private peerBlocks = new Map<string, { turnId: string; blockId: string }>();

    /** Agent CLIs whose process for this session an account change is letting go of (setAccount), with how many such releases are under way. */
    private releasing = new Map<string, number>();

    /** An agent CLI started a turn by itself: it becomes a wake turn of this session's, when it's free. */
    adoptWake(w: BackendWake) {
        if (this.closed) return;
        // From the process an account change is letting go of: not taken over under the new account.
        if (this.releasing.has(w.provider)) return this.dropAdopt(w);
        this.adopts.push(w);
        this.wake();
    }

    /**
     * A turn a CLI started by itself, in the process an account change lets go of (#408): it isn't taken over. What
     * it reported is shown and told to the model (Agent.dropAdopt), as when the session can't take one over (#305).
     */
    private dropAdopt(w: BackendWake) {
        this.adopts = this.adopts.filter((x) => x !== w);
        this.agent?.dropAdopt(w);
    }

    /** Esc, or the stop button. `queueBack`: another stop (the session closes, /goal clear), after which nothing that waits goes on. */
    interrupt(o: { queueBack?: boolean } = {}) {
        // Stopped by the user: what watches wake it again only once they send something.
        if (this.abort || this.goal.pending()) this.toolState.wakes?.pause();
        // Esc stops the answer: a background sub-agent's prompt isn't the answer's.
        this.cancelInteractions({ keepBackground: true });
        if (this.abort) {
            // Stopped again before it has stopped: nothing goes on, what waits goes back to the message box.
            this.userStop = { signal: this.abort.signal, back: Boolean(o.queueBack) || this.abort.signal.aborted };
            this.abort.abort();
            this.activity("Interrupting");
        } else {
            // Between goal turns (a check or a retry coming), stop pauses the goal.
            if (this.goal.pending()) this.goal.pause("Stopped. It continues after your next message, or /goal resume.");
            this.returnQueued();
        }
    }

    private async freezeSystemPrompt(signal: AbortSignal) {
        // Give MCP servers a moment so their instructions make it into the prompt.
        const connecting = () => [...this.ws.mcp.servers.values()].some((s) => s.status === "connecting" || s.status === "pending");
        if (connecting()) {
            this.activity("Connecting MCP servers");
            const until = Date.now() + 5000;
            while (connecting() && Date.now() < until && !signal.aborted) await new Promise((r) => setTimeout(r, 100));
        }
        if (signal.aborted) return;
        // Stopped (or closed) while its git snapshot is read: the turn ends now, not when git is done; the prompt is built again next time.
        let stop!: () => void;
        const stopped = new Promise<undefined>((r) => signal.addEventListener("abort", (stop = () => r(undefined)), { once: true }));
        try {
            const system = await Promise.race([buildSystemPrompt({ cwd: this.ws.cwd, model: this.model!, append: this.ws.mcp.instructions() || undefined, signal }), stopped]);
            if (system !== undefined && !signal.aborted && !this.closed) this.session.setSystem(system);
        } finally {
            signal.removeEventListener("abort", stop);
        }
    }

    private async generateTitle(prompt: string) {
        if (!this.client) return;
        this.titleAsked = true;
        this.titleTries++;
        // Redacted before it's cut or capitalized: then a key in it no longer looks like one.
        this.titleFrom ??= redact(prompt);
        let title: string | undefined;
        const RULES = TITLE_RULES;
        // Claude Code and Codex answer it as a one-off (backends/one-off.ts), on their light model: a CLI process of its
        // own each time. Sessions asking while one runs are asked about together after it (title-queue.ts).
        try {
            const target = await this.smallTarget();
            const key = `${target.model.provider}\0${target.model.id}\0${this.session.accountId(target.model.provider) ?? ""}`;
            const mine = (this.titleAbort = new AbortController()).signal;
            const raw = await this.engine.titles.title(key, prompt, async (prompts) => {
                // A CLI starts a process of its own for it: a few seconds more than an API call. Asked for others too, it
                // isn't stopped with this session.
                const signal = prompts.length > 1 ? AbortSignal.timeout(60_000) : AbortSignal.any([AbortSignal.timeout(45_000), mine]);
                if (prompts.length === 1) {
                    // Cut after redacting, so a registered value crossing the cut can't leave a prefix.
                    // Given as something to name: on its own, a light model answers a short request ("ok", a poem's first line).
                    return [await this.complete(`You name coding-assistant sessions for a sidebar. You're given the first request of a session, in <request> tags. Reply with only the session's title, ${RULES}`, `<request>\n${redactPrefix(prompts[0]!, 3000)}\n</request>\n\nTitle:`, signal, { target })];
                }
                const reply = await this.complete(
                    `You name coding-assistant sessions for a sidebar. Each session's first request is below, numbered. Reply with one line per session, in order, each its number, a period and its title, ${RULES}`,
                    numberedTitles(prompts.map((p) => redactPrefix(p, 1000))),
                    signal,
                    { target, maxTokens: 64 * prompts.length + 256 },
                );
                return titlesByNumber(reply, prompts.length);
            });
            mine.throwIfAborted();
            title = modelTitle(raw);
            // Not a title: the prompt said back, or a paragraph.
            if (raw && !title) this.engine.log(`session ${this.id}: the title it got was the prompt said back, or a paragraph`);
        } catch (e) {
            // Its model can't answer one at all (Antigravity, an ACP agent): the prompt names it now.
            if (e instanceof WholeTurnsOnly) this.titleTries = TITLE_TRIES;
            else this.engine.failed(`session ${this.id}: no title (try ${this.titleTries} of ${TITLE_TRIES}): ${(e as Error).message}`, e);
        }
        // The last try failed too: the first prompt that said something names it.
        if (!title && this.titleTries >= TITLE_TRIES) title = promptTitle(this.titleFrom);
        if (title && !this.session.title) this.rename(title);
        // Until one comes, the sidebar shows the first prompt; a later prompt asks again.
        else if (!title) this.titleAsked = false;
    }

    /**
     * Named again from the conversation so far (the row's or the title bar's Regenerate title), by the model and rules
     * the first title was made with. The new title, or an error: the old title stays.
     */
    async regenerateTitle(): Promise<string> {
        await this.ready;
        if (!this.client || this.closed) throw new RpcError("This session has no model to name it with.", "no_model");
        const about = conversationGist(this.session.messages);
        if (!about) throw new RpcError("Nothing to name it after yet.", "empty");
        let raw: string;
        let target: { model: ModelInfo; client: ProviderClient } | undefined;
        try {
            target = await this.smallTarget();
            raw = await this.complete(`You name coding-assistant sessions for a sidebar, from the conversation so far: what it's about now, not only how it started. Reply with only the title, ${TITLE_RULES}`, redactPrefix(about, 4000), AbortSignal.timeout(60_000), { target });
        } catch (e) {
            const refused = target && this.oneOffRefused(e, target, "make a title");
            if (refused) throw new RpcError(refused.message, "unsupported");
            this.engine.failed(`session ${this.id}: no new title: ${(e as Error).message}`, e);
            // The provider's own words (a timeout's "aborted") are in the log, as git drafts have it.
            throw new RpcError("Couldn't make a title.", "failed");
        }
        const title = modelTitle(raw);
        if (!title) {
            // The prompt said back, or a paragraph: to the user, as any other failure.
            this.engine.log(`session ${this.id}: no new title: the answer wasn't a title`);
            throw new RpcError("Couldn't make a title.", "failed");
        }
        if (this.closed) throw new RpcError("The session was closed.", "closed");
        this.rename(title);
        return title;
    }

    /** `!command` from the input box: the user runs it themselves; the model sees it with the next prompt. */
    private async runUserShell(command: string) {
        if (!command) return;
        this.busy = true;
        this.idleCompact.disarm();
        const ac = (this.abort = new AbortController());
        const turn: Turn = { id: this.newId(), prompt: { text: `!${command}` }, blocks: [], status: "running", startedAt: Date.now() };
        this.op({ op: "turn", turn });
        this.turnId = turn.id;
        const blockId = this.newId();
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
                void this.agent?.cwdChanged(from);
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
            this.turnId = undefined;
            this.setState({ busy: false, activity: undefined });
            this.setStatus("idle");
            this.flush();
        }
        await this.runQueued(ac.signal.aborted, ac.signal);
        if (!this.busy && !this.closed) this.idleCompact.arm();
    }

    async compact(instructions?: string, opts: { idle?: boolean } = {}) {
        const idle = Boolean(opts.idle);
        // On the model being switched to, as a prompt would be.
        while (this.switching) await this.switching.catch(() => undefined);
        this.checkCommitting();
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
            await agent.compact({ auto: idle, signal: ac.signal, instructions, idle });
        } catch (e) {
            if (!ac.signal.aborted) {
                // An idle one leaves the conversation as it was: worth a word, not an alarm.
                if (idle) this.notice(`Couldn't compact while idle: ${redact((e as Error).message)}. The conversation is unchanged.`, "warn");
                else this.notice(`Compaction failed: ${redact((e as Error).message)}`, "error");
            }
        } finally {
            this.notStopped(agent);
            this.busy = false;
            this.idleCompacting = false;
            this.abort = undefined;
            this.setState({ busy: false, activity: undefined });
            if (!idle) this.setStatus("idle");
            done?.();
        }
        // Not awaited: session.compact answers once the compaction is done, not after the next turn.
        // An idle compaction a message cancelled runs that message rather than handing it back.
        void this.runQueued(ac.signal.aborted && !(idle && this.queued.length), ac.signal);
    }

    // -----------------------------------------------------------------------
    // Rewind and changes

    /** Whether the Rewind dialog offers to undo the last file restore. */
    rewindCanUndo(): boolean {
        return !!lastUndo(this.rewindSnapshots());
    }

    /** Once the turn just answered is recorded (its closing snapshot ends a moment after the reply): what rewindTargets counts has it. */
    async rewindSettled(): Promise<void> {
        await this.rewindSnapshots()?.settledSoon();
    }

    rewindTargets(): RewindTargetInfo[] {
        const history = FileHistory.for(this.session);
        const snapshots = this.rewindSnapshots();
        // When each was sent, from its turn: the same prompt sent twice is told apart by it.
        const sent = new Map<number, number>();
        for (const turn of this.view.turns) if (turn.prompt?.index !== undefined && turn.startedAt) sent.set(turn.prompt.index, turn.startedAt);
        return rewindTargets(this.session.messages)
            .reverse()
            .map((t) => {
                const { tracked, whole, files } = changedBy(snapshots, history, t.checkpoint);
                const at = sent.get(t.index);
                return { index: t.index, text: t.text, tracked, files, ...(whole ? { whole } : {}), ...(t.backends.length ? { backends: t.backends } : {}), ...(this.beforeFork(t.index) ? { forked: true } : {}), ...(at ? { at } : {}) };
            });
    }

    /** The turn snapshots a rewind restores files from: only in a trusted folder, where they're recorded (they read the repository). */
    private rewindSnapshots(): TurnSnapshots | undefined {
        return this.ws.trusted ? TurnSnapshots.for(this.session, this.ws.cwd) : undefined;
    }

    /** A prompt this session was forked with: the files changed before the fork are in the original's history, not here. */
    private beforeFork(index: number): boolean {
        return beforeFork(this.session.meta, this.session.messages[index], index);
    }

    // -----------------------------------------------------------------------
    // Forking

    /** Whether the turn `id` is built here already (the window's, and those read since): forkPoint needs only it. */
    hasTurn(id: string): boolean {
        return this.view.turns.some((t) => t.id === id);
    }

    /**
     * Where a fork from the turn of the prompt at `index` ends (session.fork),
     * checked against what the window showed: that turn (by id, which is new
     * once a rewind rebuilds the timeline) with this prompt and its text.
     */
    forkPoint(index: unknown, text: string, turnId: string): number {
        this.canFork(index, text, turnId);
        return Math.min(forkCut(this.session.messages, index as number), this.runStart ?? Infinity);
    }

    /**
     * Whether a fork can be made there (forkPoint), throwing why not. `soon` (a fork shown before it's made): its
     * messages not read for it where they aren't (35 ms, a Claude Code session of 100,000 items); making the fork
     * checks that again, and fails as it would here.
     */
    canFork(index: unknown, text: string, turnId: string, soon = false) {
        if (typeof index !== "number" || !Number.isInteger(index)) throw new RpcError("index must be an integer");
        const digest = soon ? this.session.historyDigest : undefined;
        if (!(digest && index < digest.from) && !isForkTarget(this.session.messageAt(index))) throw new RpcError("That isn't one of this conversation's prompts (one from before a compaction can't be forked from).");
        if (this.runStart !== undefined && index >= this.runStart) throw new RpcError("That turn is still running. Fork from it once it's done, or interrupt it first.", "busy");
        const shown = this.view.turns.find((t) => t.id === turnId);
        const shownIndex = shown?.imported ? shown.pos?.index : shown?.prompt?.index;
        if (!shown || shown.archived || shownIndex !== index || shown.prompt?.text !== text) throw new RpcError("The conversation changed since this was shown; nothing was forked.", "stale");
    }

    /** Notes that were pending at a fork's cut: they went out with the prompt there (as a rewind to it would queue them again). */
    notesAt(cut: number): string[] {
        const next = this.session.messages[cut];
        return next?.role === "user" ? promptNotes(next) : [];
    }

    /** Just forked: the notes pending at the cut go with the first prompt here, and so does the mode it has now. */
    forkedFrom(notes: string[]) {
        // A fork must keep its selected mode on reopen even with the default effort.
        this.recordState();
        if (!this.agent) return;
        for (const n of notes) this.agent.addReminder(n);
        if (this.mode === "plan") this.agent.noteModeChange("default", "plan");
        else this.agent.addReminder(`The permission mode is "${MODE_INFO[this.mode].label}": ${MODE_INFO[this.mode].description}`);
    }

    private target(index: number) {
        const t = rewindTargets(this.session.messages).find((x) => x.index === index);
        if (!t) throw new Error("That prompt can't be rewound to (it may have been compacted).");
        return t;
    }

    async rewindPlan(index: number, alongside: string[] = []): Promise<RewindPlanInfo> {
        const t = this.target(index);
        const message = this.session.messages[index]!, count = this.session.messageCount;
        const plan = await planFileRestore({ snapshots: this.rewindSnapshots(), history: FileHistory.for(this.session), checkpoint: t.checkpoint, alongside });
        const root = canonical(this.ws.cwd);
        const rel = (p: string) => displayPath(p, root);
        const planId = this.newId();
        // The conversation moved on while the files were read: what was planned is for another conversation.
        if (this.session.messages[index] !== message || this.session.messageCount !== count) throw new Error("The conversation changed meanwhile. Open Rewind again.");
        this.rewindShown = { id: planId, index, message, count, plan };
        const backends = backendsIn(this.session.messages, index);
        return {
            index,
            planId,
            ...(this.beforeFork(index) ? { forked: true } : {}),
            ...(backends.length ? { backends } : {}),
            tracked: plan.whole || t.checkpoint !== undefined && !!FileHistory.for(this.session),
            ...(plan.whole ? { whole: true } : {}),
            ...(plan.refused ? { refused: plan.refused } : {}),
            // A long list cut, outside changes first: they're the ones to look at.
            restore: [...plan.items].sort((a, b) => Number(Boolean(b.outside && !b.undoable)) - Number(Boolean(a.outside && !a.undoable))).slice(0, REWIND_LISTED).map((i) => ({ path: rel(i.path), action: i.action, outside: Boolean(i.outside && !i.undoable) })),
            ...(plan.items.length > REWIND_LISTED ? { more: plan.items.length - REWIND_LISTED } : {}),
            skipped: plan.skipped.map((i) => ({ path: rel(i.path), reason: i.reason })),
        };
    }

    /**
     * Restore what rewindPlan showed (`planId`), as the terminal's /rewind does:
     * a file changed since then is left alone (it fails, with the reason), and
     * nothing happens if the conversation moved on.
     */
    async rewind(index: number, planId: string, code: boolean, conversation: boolean, alongside: string[] = []): Promise<RewindResult> {
        this.checkCommitting();
        if (this.busy) throw new Error("Wait for the current response to finish, or interrupt it first.");
        const t = this.target(index);
        const shown = this.rewindShown;
        // A turn since (one running when it was shown, say) may have changed files the plan doesn't know about.
        if (!shown || shown.id !== planId || shown.index !== index || this.session.messages[index] !== shown.message || this.session.messageCount !== shown.count) {
            throw new Error("The conversation changed since this was shown; nothing was rewound. Open Rewind again.");
        }
        this.rewindShown = undefined;
        // What the prompt carried goes back to the box with its text: a pasted text exists nowhere else.
        const attached = shown.message.role === "user" ? shown.message.content.filter((p): p is AttachedPart => p.type === "image" || p.type === "file") : [];
        const plan = shown.plan;
        const backends = backendsIn(this.session.messages, index);
        const root = canonical(this.ws.cwd);
        const rel = (p: string) => displayPath(p, root);
        let restored: string[] = [];
        let failed: { path: string; error: string }[] = [];
        let undo: string | undefined;
        let rewindConversation = conversation;
        if (code && plan.items.length) {
            this.restoring = true;
            let r: Awaited<ReturnType<typeof restoreFiles>>;
            try {
                r = await restoreFiles(plan, { alongside });
            } finally {
                this.restoring = false;
            }
            restored = r.done.map(rel);
            failed = r.failed.map((f) => ({ path: rel(f.path), error: f.error }));
            undo = r.undo;
            if (!undo && r.done.length) dropUndo(FileHistory.for(this.session)?.dir);
            this.forgetReads(r.done);
            if (conversation && failed.length) rewindConversation = false;
            if (!rewindConversation && r.done.length) this.agent?.addReminder(`The user restored these files to how they were before an earlier prompt (/rewind), undoing the changes made to them since. Read them again before editing them:\n${restored.map((p) => `- ${p}`).join("\n")}`);
        }
        if (rewindConversation) {
            // The turns from this prompt on leave the review pane's list with the conversation (checkpoints are increasing times).
            const from = this.session.messages.slice(index).flatMap((m) => (m.role === "user" && m.meta?.checkpoint !== undefined ? [m.meta.checkpoint] : []))[0];
            if (from !== undefined) {
                this.rewindSnapshots()?.rewound(from);
                // Where the session's latest work is may be a turn that's gone now.
                this.showWorkingIn(this.workingIn);
            }
            if (this.agent) this.agent.rewind(index);
            else {
                this.session.rewind(index);
                resetToolState(this.toolState, this.session.messages);
                this.classifier.clearCache();
            }
            const kept = [...(code ? [] : plan.items), ...plan.skipped];
            if (kept.length) this.agent?.addReminder(`The user rewound the conversation to an earlier point (/rewind), but these files weren't restored and still have changes made after that point:\n${kept.map((it) => `- ${rel(it.path)}`).join("\n")}`);
            // What a backend changed wasn't tracked: what wasn't restored is still there.
            if (backends.length && !(code && plan.whole)) this.agent?.addReminder(untrackedChangesNote(backends, restored));
            this.rebuild();
        }
        // Only a conversation rewound has less in it: files restored alone leave the context as it was.
        this.setState({ filesChanged: this.filesChanged(), todos: this.toolState.todos.map((x) => ({ ...x })), ...(rewindConversation ? { contextTokens: this.contextRewound() } : {}), suggestions: shownSuggestions(this.session.suggestions.values()) });
        this.recordState();
        this.flush();
        // What the rewind took away isn't suggested any more, for the other sessions in its repository either.
        this.engine.suggestionsKept(this);
        // It had a row (there was a prompt to rewind to): the row hears of it even when nothing is left in it.
        this.engine.sessionChanged(this, true);
        return { restored, failed, text: t.text, ...toWire(attached), ...(undo ? { undo } : {}) };
    }

    /** Read state forgotten for files changed under the model: it must read them again before editing them. */
    private forgetReads(paths: string[]) {
        const changed = new Set(paths);
        for (const p of [...this.toolState.fileState.keys()]) if (changed.has(canonical(p))) this.toolState.fileState.delete(p);
    }

    /** Put the files a rewind restored (`undo`, its result's; without one, the session's last) back as they were before it. */
    async rewindUndo(undo?: string): Promise<{ restored: string[]; failed: { path: string; error: string }[] }> {
        this.checkCommitting();
        if (this.busy) throw new Error("Wait for the response to finish, or stop it.");
        const last = !undo;
        if (last) undo = lastUndo(this.rewindSnapshots());
        if (!undo || !canUndoRestore(this.rewindSnapshots(), undo)) throw new Error(last ? "There's no file restore to undo." : "That restore can't be undone any more.");
        this.restoring = true;
        let r: Awaited<ReturnType<typeof undoRestore>>;
        try {
            r = await undoRestore(this.rewindSnapshots(), undo, FileHistory.for(this.session));
        } finally {
            this.restoring = false;
        }
        const root = canonical(this.ws.cwd);
        const restored = r.done.map((p) => displayPath(p, root));
        this.forgetReads(r.done);
        if (restored.length) this.agent?.addReminder(`The user undid a file restore (/rewind): these files are back as they were before it. Read them again before editing them:\n${restored.map((p) => `- ${p}`).join("\n")}`);
        this.setState({ filesChanged: this.filesChanged() });
        this.engine.sessionChanged(this);
        return { restored, failed: r.failed.map((f) => ({ path: displayPath(f.path, root), error: f.error })) };
    }

    /** The timeline again from the transcript (after a rewind). */
    private rebuild() {
        // Every step it logged, to build them from (a session opened from its store read only what it runs on).
        this.ui.full();
        // The turns kept as they are (rebuildSegment) are all of them, those not read from the store yet too.
        try {
            this.readStored();
        } catch {
            // All of them built from the logs instead.
            this.store?.close();
            this.store = undefined;
            return this.rebuildAll();
        }
        if (this.rebuildSegment()) return;
        this.rebuildAll();
    }

    private rebuildAll() {
        // Every turn from the logs: the first prompt is theirs, whatever the store said.
        this.storedFirst = undefined;
        const segments = readSegments(this.session.path);
        const turns = replay({ segments: segments.length ? segments : [{ messages: [] }], current: this.session.messages, currentNotices: this.session.notices, ui: this.ui, meta: (c) => this.toolMeta(c), newId: () => this.newId() });
        // Sub-agents whose calls are still there keep what was seen of them (their turns have new ids).
        const agents = agentsFromTurns(turns, this.model && modelRef(this.model), this.ui.agents).map((r) => {
            const live = this.view.agents.find((a) => a.id === r.id && !a.replayed);
            // One still working goes on being logged under its turn's new id.
            if (live && this.backendTurns.has(live.turnId)) this.backendTurns.set(r.turnId, this.segment);
            return live ? { ...this.agentFull(live), turnId: r.turnId } : r;
        });
        // And the ones each kept one started of its own (its call is in that one's activity), in its turn.
        for (const a of this.view.agents) {
            const up = a.parentId ? agents.find((x) => x.id === a.parentId && !x.replayed) : undefined;
            if (up && !agents.some((x) => x.id === a.id)) agents.push({ ...this.agentFull(a), turnId: up.turnId });
        }
        // The windows get its last turns, and how many came before (session.turns has them), as when it opens: a long
        // session rebuilt isn't sent whole. The turns are new: this view takes them as they are, and what's sent is a copy.
        const from = Math.max(0, turns.length - RESET_TURNS);
        const sent = from ? agentsFor(agents, turns.slice(from), false) : undefined;
        this.op({ op: "reset", turns, agents }, sent ? { op: "reset", turns: structuredClone(turns.slice(from)).map((t) => ((t.blocks = slimEdits(t.blocks)), t.status !== "running" && omitThinking(t.blocks), t)), agents: sent.agents, earlier: from, ...(sent.more ? { agentsMore: sent.more } : {}) } : undefined);
        // Built anew: a long session's store starts again with them, and keeps all but the latest.
        if (this.store || turns.length > KEEP_BUILT) this.storeOlderSoon(this.store ?? TurnStore.of(this.session.path, this.id, [this.session.path, this.ui.path]));
    }

    /**
     * Only the current segment's turns built again (a rewind doesn't reach past the last compaction): those before, up
     * to and with its compaction's turn, kept as they are (and where they are in the store). Rebuilding all of a 30,000-
     * item session read its whole file and stored every turn again: 320 ms. False when it can't (no compaction, or the
     * last one kept a prompt that began before it): then all of them are.
     */
    private rebuildSegment(): boolean {
        const seg = this.segment;
        if (seg === 0 || this.session.lastCompactKept) return false;
        const at = this.view.turns.findIndex((t) => t.pos?.seg === seg && t.pos.index === -1);
        if (at < 0) return false;
        const keep = this.view.turns.slice(0, at + 1);
        const fresh = replay({ segments: [{ messages: [] }], current: this.session.messages, currentNotices: this.session.notices, ui: this.ui, meta: (c) => this.toolMeta(c), newId: () => this.newId(), from: { segment: seg, marked: true } });
        const kept = new Set(keep.map((t) => t.id));
        // Sub-agents of the kept turns stay as they are; the rest as a rebuild makes them (rebuild).
        const made = agentsFromTurns(fresh, this.model && modelRef(this.model), this.ui.agents).map((r) => {
            const live = this.view.agents.find((a) => a.id === r.id && !a.replayed);
            if (live && this.backendTurns.has(live.turnId)) this.backendTurns.set(r.turnId, this.segment);
            return live ? { ...this.agentFull(live), turnId: r.turnId } : r;
        });
        for (const a of this.view.agents) {
            const up = a.parentId ? made.find((x) => x.id === a.parentId && !x.replayed) : undefined;
            if (up && !made.some((x) => x.id === a.id)) made.push({ ...this.agentFull(a), turnId: up.turnId });
        }
        const agents = [...this.view.agents.filter((a) => kept.has(a.turnId) && !made.some((m) => m.id === a.id)), ...made];
        const turns = [...keep, ...fresh];
        // The windows get its last turns, as when it opens, each whole (a kept one may be in the store).
        const from = Math.max(0, turns.length - RESET_TURNS);
        const shown = turns.slice(from);
        const sent = agentsFor(agents, shown, !from, (a) => this.agentFull(a));
        const reset: SessionOp = { op: "reset", turns: shown.map((t) => this.sent(t)), agents: sent.agents, ...(from ? { earlier: from } : {}), ...(sent.more ? { agentsMore: sent.more } : {}) };
        this.op({ op: "reset", turns, agents }, reset);
        if (this.store) {
            // Those it had built that are gone: nothing to keep of them.
            for (const t of this.built) if (!turns.includes(t)) this.built.delete(t);
            // Fewer turns after it: one kept as its head may be among the latest now, which are built.
            this.buildLatest();
            // Those after the kept ones are new: looked at from there.
            this.trimmedTo = Math.min(this.trimmedTo, keep.length);
            this.trimBuilt();
        } else if (turns.length > KEEP_BUILT) this.storeOlderSoon(TurnStore.of(this.session.path, this.id, [this.session.path, this.ui.path]));
        return true;
    }

    /**
     * What git says changed in the session's folder, whoever changed it; or, with `worktree`, in another
     * worktree of its repository (only one `git worktree list` reports: never any other folder).
     */
    async gitChanges(req: { scope: GitScope; base?: string; baseToken?: string; path?: string; pathToken?: string; turnId?: number; worktree?: string; commit?: string; ignoreWhitespace?: boolean; full?: boolean; lines?: number; summary?: boolean }): Promise<GitChangesInfo> {
        const { worktree, pathToken, baseToken, lines, summary, ...rest } = req;
        let other: { real: string; gitDir: string } | undefined;
        let place: TurnPlace | undefined;
        if (worktree !== undefined) {
            const w = await sessionWorktree(this.ws.cwd, worktree);
            if (!w.current) {
                // A turn of this session's in another worktree: what it recorded doing there (TurnPlace). Turns' snapshots are of its own folder.
                if (rest.scope === "last-turn") throw new RpcError("Turns are recorded for this session's own folder only.", "invalid");
                if (rest.scope === "turn") {
                    place = await TurnSnapshots.for(this.session, this.ws.cwd)?.placeOf(rest.turnId!, (path) => sameFolder(path, w.real));
                    if (!place) throw new RpcError("That turn didn't work in this worktree.", "not_found");
                }
                other = w;
            }
        }
        // Names shown redacted come back as handles, for the folder they were listed in.
        const root = other?.real ?? this.ws.cwd;
        if (pathToken !== undefined) rest.path = this.gitHandles.resolve("path", root, pathToken);
        if (baseToken !== undefined) rest.base = this.gitHandles.resolve("ref", root, baseToken);
        try {
            let info: GitChangesInfo;
            if (other && place?.frozen) {
                // As the turn left its files there, kept as it ended.
                info = await TurnSnapshots.for(this.session, this.ws.cwd)!.placeDiff(place, rest.turnId!, other.real, { path: rest.path, ignoreWhitespace: rest.ignoreWhitespace, full: rest.full });
            } else if (other && rest.scope === "session") {
                // What the session changed there over its turns there, transported across any merges/pulls/rebases/checkouts/resets.
                info = (await this.turnSnapshots()?.sessionInDiff(other, (path) => sameFolder(path, other.real), { path: rest.path, ignoreWhitespace: rest.ignoreWhitespace, full: rest.full })) ?? { repo: true, scope: "session", sessionShown: true, files: [], added: 0, removed: 0, tracked: true, bases: [], more: 0 };
            } else if (other && place?.from) {
                // Live fallback when the turn's place wasn't frozen: still transports across the turn's recorded reflog range.
                info = await TurnSnapshots.for(this.session, this.ws.cwd)!.placeFallbackDiff(place, rest.turnId!, other, { path: rest.path, ignoreWhitespace: rest.ignoreWhitespace, full: rest.full });
            } else if (other && place) {
                // A worktree the turn made (no `from`): its whole branch against `place.base`.
                info = await gitChanges(other.real, { scope: "branch", base: place.base, ...(place.paths ? { only: place.paths } : {}), path: rest.path, ignoreWhitespace: rest.ignoreWhitespace, full: rest.full }, undefined, { gitDir: other.gitDir });
                info = turnInPlace(info, place, rest.turnId!);
            } else if (other) {
                // A new chat's own worktree against the main branch: from the commit it was made at, as its session counts it.
                // Not one that took a branch already there (ownBranch false): that branch's earlier commits are its work too.
                const shared = rest.scope === "branch" && rest.base === undefined ? sharedLocal(other.real) : undefined;
                const since = shared && readMarker(shared.worktree)?.ownBranch !== false ? await startCommit(other) : undefined;
                info = await gitChanges(other.real, { scope: rest.scope, base: rest.base, path: rest.path, commit: rest.commit, ignoreWhitespace: rest.ignoreWhitespace, full: rest.full, ...(since ? { since } : {}) }, undefined, { gitDir: other.gitDir });
            }
            else {
                // Its own worktree, against the main branch: from the commit it was made at, when that's later (the main
                // branch's commits not pushed yet aren't its work).
                const home = rest.scope === "branch" && rest.base === undefined ? (await this.owned()).find((m) => m.ownBranch && this.isHome(m.path)) : undefined;
                const since = home ? await startCommit(home.made) : undefined;
                info = await gitChanges(this.ws.cwd, since ? { ...rest, since } : rest, this.turnSnapshots());
            }
            // Another worktree: the turns that changed files there, to pick among.
            if (other && rest.path === undefined) {
                const turns = await this.turnSnapshots()?.turnsIn((path) => sameFolder(path, other.real));
                if (turns?.length) info = { ...info, turns };
            }
            // A turn of a session that made worktrees lists only those (and the main checkout, shared): another's it
            // ran beside isn't its work.
            // One it made and removed since was its own as the turn ran. One that's gone and that it has no record of
            // (removed before an old session's calls were read for what they made) stays: who made it can't be told.
            if (!other && info.places?.length) {
                const made = (await this.madeNow()).map((m) => m.path);
                info = applyVisiblePlaces(info, made.length ? (p) => p.main || ownedPath(made, p.path) || !existsSync(p.path) : undefined);
            }
            // Cut to what was asked for only as it's sent: the diff made (and kept, and shared) is the whole one.
            return this.gitHandles.shown(rest.path === undefined ? replyLines(info, { lines, summary }) : info, root);
        } catch (e) {
            throw redactedError(e);
        }
    }

    /** HEAD's recent commits, in the session's folder or another worktree of its repository: when the review pane's commit list opens. */
    async gitLog(worktree?: string): Promise<{ commits: GitLogEntry[]; more: boolean }> {
        const w = worktree !== undefined ? await sessionWorktree(this.ws.cwd, worktree) : undefined;
        try {
            return w && !w.current ? await gitLog(w.real, { gitDir: w.gitDir }) : await gitLog(this.ws.cwd);
        } catch (e) {
            throw redactedError(e);
        }
    }

    /** Names this session showed redacted in Git changes, by their handles (GitHandles). */
    readonly gitHandles = new GitHandles();

    /** The files to commit: as named, and by handle (in the session's own folder). */
    private gitPaths(paths: string[], tokens: string[] = []): string[] {
        return [...paths, ...tokens.map((t) => this.gitHandles.resolve("path", this.ws.cwd, t))];
    }

    /** The worktrees of the session's repository, for the diff reader to look at. */
    worktrees(): Promise<SessionWorktreeInfo[]> {
        return sessionWorktrees(this.ws.cwd);
    }

    /** Its sub-agents, as the GUI has them. */
    get agentRuns(): readonly AgentRun[] {
        return this.view.agents;
    }

    private checkCommitting() {
        if (this.committing) throw new RpcError("Wait for the commit to finish before starting more work.", "busy");
        if (this.restoring) throw new RpcError("Wait for the files to be restored before starting more work.", "busy");
    }

    private checkGitCommit(action = "committing") {
        if (!this.ws.trusted) throw new RpcError(action === "committing" ? "Trust this folder before committing: Git commits run the repository's hooks." : "Trust this folder before publishing: Git transports can run configured programs.", "needs_trust", this.ws.cwd);
        if (this.closed) throw new RpcError("This session was closed.", "busy");
        if (!this.settled(false)) throw new RpcError(`This session is still working. Wait for its responses, questions, shells, and tasks to finish before ${action}.`, "busy");
    }

    /** Still at work (a turn, a question, a shell, a task): its folder's branch and files mustn't change under it. */
    async workingForGit(): Promise<boolean> {
        await this.yieldIdleCompaction();
        return !this.closed && !this.settled(false);
    }

    /** Holds the session (no turn starts) while `work` changes its folder's branch or files; the header's branch after. */
    async holdForGit<T>(work: Promise<T>): Promise<T> {
        this.committing = true;
        this.commitDone = work;
        try {
            return await work;
        } finally {
            this.committing = false;
            this.commitDone = undefined;
            if (!this.closed) this.showWorkingIn(this.workingIn);
        }
    }

    /** The folder's branch may have moved (engine.branchMoved): the header shows the one it's on now. */
    branchMoved() {
        if (!this.closed) this.showWorkingIn(this.workingIn);
    }

    async gitCommit(paths: string[], message: string, expectedHead?: GitCommitHead, pathTokens?: string[], newBranch?: string): Promise<GitCommitInfo> {
        await this.yieldIdleCompaction();
        this.checkGitCommit();
        const files = this.gitPaths(paths, pathTokens);
        let head = expectedHead;
        if (head?.branchToken !== undefined) {
            const { branchToken, ...rest } = head;
            head = { ...rest, branch: this.gitHandles.resolve("ref", this.ws.cwd, branchToken) };
        }
        this.committing = true;
        this.commitAbort = new AbortController();
        const done = gitCommit(this.ws.cwd, files, message, { expectedHead: head, signal: this.commitAbort.signal, newBranch });
        this.commitDone = done;
        try {
            const info = await done;
            // On a new branch: so is every session open in this folder.
            if (newBranch) this.engine.branchMoved(this.ws.cwd);
            return { ...info, subject: redact(info.subject), ...(info.branch !== undefined ? { branch: redact(info.branch) } : {}) };
        } catch (e) {
            throw redactedError(e);
        } finally {
            this.committing = false;
            this.commitDone = undefined;
            this.commitAbort = undefined;
        }
    }

    async gitPublishInfo() {
        // ws.trusted may be implicit. git-publish audits transport config and
        // requires trustedByUser before any repository-controlled network helper.
        this.checkGitCommit("publishing");
        return gitPublishInfo(this.ws.cwd);
    }

    /** The branch's pull request, read at most once a minute for the branch checked out then. */
    private prRead?: { at: number; branch?: string; promise: Promise<{ pr?: GitPrInfo }> };
    gitPrState() {
        if (!this.ws.trusted || this.closed) return Promise.resolve({});
        // The branch checked out now, from the HEAD file (a terminal's checkout may not have reached the header yet).
        // When that can't say (a reftable repository, say), nothing read before is trusted.
        const branch = headBranch(this.ws.cwd);
        if (branch === undefined || !this.prRead || Date.now() - this.prRead.at >= 60_000 || this.prRead.branch !== branch) {
            const read = {
                at: Date.now(),
                branch,
                promise: gitPrState(this.ws.cwd).then((pr) => {
                    // Another branch checked out while it was read: it may be that one's, so it isn't kept.
                    if (headBranch(this.ws.cwd) !== branch && this.prRead === read) this.prRead = undefined;
                    // Merged or closed: with auto-settle on, the session is done with (engine.ts prEnded).
                    if ((pr?.state === "merged" || pr?.state === "closed") && !this.closed) this.engine.prEnded(this);
                    return { pr };
                }),
            };
            this.prRead = read;
        }
        return this.prRead.promise;
    }

    async gitPublish(request: GitPublishRequest) {
        await this.yieldIdleCompaction();
        this.checkGitCommit("publishing");
        this.committing = true;
        this.commitAbort = new AbortController();
        const branch = headBranch(this.ws.cwd);
        const done = gitPublish(this.ws.cwd, request, this.commitAbort.signal);
        this.commitDone = done;
        try {
            const result = await done;
            // Kept for the branch it was published from, unless another was checked out meanwhile (its PR is then
            // looked up for whichever that is).
            this.prRead = branch !== undefined && headBranch(this.ws.cwd) === branch ? { at: Date.now(), branch, promise: Promise.resolve(result) } : undefined;
            return result;
        } finally {
            this.committing = false;
            this.commitDone = undefined;
            this.commitAbort = undefined;
        }
    }

    async gitCommitMessage(paths: string[], pathTokens?: string[]): Promise<GitCommitMessageInfo> {
        await this.ready;
        this.checkGitCommit();
        const files = this.gitPaths(paths, pathTokens);
        const target = await this.draftTarget("generate messages");
        // The prompt redacts what it shows the model, names included.
        const prompt = await gitCommitPrompt(this.ws.cwd, files).catch((e) => { throw redactedError(e); });
        const message = await this.draft(target, "generate messages", COMMIT_MESSAGE_SYSTEM, prompt, 30_000);
        if (!message.trim()) throw new RpcError(DRAFT_FAILED["generate messages"]);
        return { message, model: modelRef(target.model) };
    }

    /**
     * The model that drafts git text, as titles pick theirs (smallTarget): the small model set in Settings on whichever
     * provider, else the session's provider's small default, else the session's own model. Only with none of those is
     * there nothing to ask.
     */
    private async draftTarget(what: DraftWhat): Promise<{ model: ModelInfo; client: ProviderClient }> {
        if ((!this.model || !this.client) && !this.settings().smallModel) throw new RpcError(`Set a small model in Settings to ${what}.`, "no_model");
        try {
            return await this.smallTarget();
        } catch {
            // Only a session without a model gets here (a set small model whose provider is gone falls back to it).
            throw new RpcError(`Set a small model in Settings to ${what}.`, "no_model");
        }
    }

    /**
     * A git draft on `target`. A CLI starts a process of its own for it, so it gets longer. The provider's own failure
     * (a timeout, "aborted", an HTTP error) is logged; the user is told only that there's no draft.
     */
    private async draft(target: { model: ModelInfo; client: ProviderClient }, what: DraftWhat, system: string, prompt: string, ms: number, maxTokens?: number): Promise<string> {
        try {
            return await this.complete(system, prompt, AbortSignal.timeout(isAgentBackend(target.client) ? Math.max(ms, 60_000) : ms), { target, ...(maxTokens ? { maxTokens } : {}) });
        } catch (e) {
            const refused = this.oneOffRefused(e, target, what);
            if (refused) throw refused;
            this.engine.failed(`session ${this.id}: couldn't ${what}: ${(e as Error)?.message ?? e}`, e);
            throw new RpcError(DRAFT_FAILED[what], "draft_failed");
        }
    }

    /** A model that runs whole turns only (an ACP agent, Antigravity) can't answer one-off requests: what to change instead. */
    private oneOffRefused(e: unknown, target: { model: ModelInfo }, what: string): RpcError | undefined {
        if (!(e instanceof WholeTurnsOnly)) return undefined;
        const set = this.settings().smallModel === modelRef(target.model);
        return new RpcError(`${providerLabel(target.model.provider)} can't ${what}. Choose ${set ? "another" : "a"} small model in Settings.`, "no_model");
    }

    /** A pull request's title and description into `base`, from this branch's commits and diff and the repository's template. */
    async gitPrText(base?: string): Promise<GitPrTextInfo> {
        await this.ready;
        this.checkGitCommit("publishing");
        const target = await this.draftTarget("generate pull request text");
        const prompt = await gitPrPrompt(this.ws.cwd, base).catch((e) => { throw redactedError(e); });
        const reply = await this.draft(target, "generate pull request text", PR_TEXT_SYSTEM, prompt, 60_000, 2048);
        const text = parsePrText(reply);
        if (!text) throw new RpcError(DRAFT_FAILED["generate pull request text"]);
        return { ...text, model: modelRef(target.model) };
    }

    /** A branch name for `text`, after the worktree.branchPrefix setting. */
    async gitBranchName(text: string): Promise<GitBranchNameInfo> {
        await this.ready;
        if (!text.trim()) throw new RpcError("Write a commit message first.", "invalid");
        const target = await this.draftTarget("suggest branch names");
        const reply = await this.draft(target, "suggest branch names", BRANCH_NAME_SYSTEM, branchPrompt(text), 30_000, 100);
        const branch = branchName(reply, worktreeSettings(this.settings()).branchPrefix);
        if (!branch) throw new RpcError(DRAFT_FAILED["suggest branch names"]);
        return { branch, model: modelRef(target.model) };
    }

    changes(): ChangesInfo {
        const history = FileHistory.for(this.session);
        if (!history) return { files: [], added: 0, removed: 0, tracked: false };
        const root = canonical(this.ws.cwd);
        const files = [];
        let added = 0;
        let removed = 0;
        for (const o of history.originals()) {
            const rel = displayPath(o.path, root);
            if (o.skipped) {
                files.push({ path: rel, status: "modified" as const, added: 0, removed: 0, hunks: [], note: `No saved copy (${o.skipped})` });
                continue;
            }
            const beforeBuf = o.hash ? history.savedCopy(o.hash) : null;
            if (o.hash && !beforeBuf) {
                files.push({ path: rel, status: "modified" as const, added: 0, removed: 0, hunks: [], note: "The saved copy is missing" });
                continue;
            }
            let afterBuf: Buffer | null = null;
            try {
                afterBuf = existsSync(o.path) ? readFileSync(o.path) : null;
            } catch {
                afterBuf = null;
            }
            if (beforeBuf === null && afterBuf === null) continue;
            if (beforeBuf && afterBuf && beforeBuf.equals(afterBuf)) continue;
            const before = beforeBuf === null ? null : bufText(beforeBuf);
            const after = afterBuf === null ? null : bufText(afterBuf);
            if (before === undefined || after === undefined) {
                files.push({ path: rel, status: beforeBuf === null ? ("added" as const) : afterBuf === null ? ("deleted" as const) : ("modified" as const), added: 0, removed: 0, hunks: [], note: "Binary file" });
                continue;
            }
            const d = fileDiff(rel, before === null ? null : redact(before), after === null ? null : redact(after));
            added += d.added;
            removed += d.removed;
            files.push(d);
        }
        files.sort((a, b) => a.path.localeCompare(b.path));
        return { files, added, removed, tracked: true };
    }

    toolOutput(toolId: string): string {
        const find = (messages: Message[]) => {
            for (const m of messages) {
                if (m.role !== "user") continue;
                for (const p of m.content) if (p.type === "tool_result" && p.toolCallId === toolId) return p.content;
            }
            return undefined;
        };
        // From before a compaction, it's still in the transcript file (and still shown).
        const out = find(this.session.messages) ?? readSegments(this.session.path).reduce<string | undefined>((hit, seg) => hit ?? find(seg.messages), undefined);
        if (out === undefined) throw new Error("That output is no longer in the conversation.");
        return redact(out);
    }

    /** Keeps a result's images for its row (tool-images.ts); none when they can't be kept. */
    private keepToolImages(images: readonly ImagePart[]): string[] {
        try {
            return keepImages(toolImagesDir(this.session.path, this.id), images);
        } catch {
            return [];
        }
    }

    /** An image a call's result brought, by its key: kept, else from the transcript (a session from the terminal). */
    toolImage(key: string): { mediaType: string; data: string } {
        if (!IMAGE_KEY.test(key)) throw new RpcError("That isn't an image key.", "invalid");
        const kept = readKept(toolImagesDir(this.session.path, this.id), key);
        if (kept) return kept;
        const find = (messages: Message[]) => {
            for (const m of messages) {
                if (m.role !== "user") continue;
                for (const p of m.content) if (p.type === "tool_result") for (const i of p.images ?? []) if (imageKey(i) === key) return { mediaType: i.mediaType, data: i.data };
            }
            return undefined;
        };
        const found = find(this.session.messages) ?? readSegments(this.session.path).reduce<{ mediaType: string; data: string } | undefined>((hit, seg) => hit ?? find(seg.messages), undefined);
        if (!found) throw new RpcError("That image is no longer kept.", "not_found");
        return found;
    }

    /** The images of the prompt at `pos` (Turn.pos), from before a compaction too. */
    promptImages(seg: number, index: number): { mediaType: string; data: string }[] {
        // Opened from a digest of its messages (Session.read), an earlier prompt's from where they're kept, by the keys
        // the digest has of them; not kept yet (from before, or the terminal), each prompt's are kept as they're read.
        if (!Number.isInteger(index) || index < 0) throw new RpcError("That prompt is no longer in the conversation.", "not_found");
        const digest = seg === this.segment ? this.session.historyDigest : undefined;
        const keys = digest && index < digest.from ? digest.images?.find(([i]) => i === index)?.[1] : undefined;
        if (keys) {
            const dir = toolImagesDir(this.session.path, this.id);
            const kept = keys.map((k) => readKept(dir, k));
            if (kept.every((k) => k !== undefined)) return kept as { mediaType: string; data: string }[];
            for (const m of this.session.messages) if (m.role === "user") this.keepToolImages(m.content.filter((p): p is ImagePart => p.type === "image"));
        }
        // The last turn's prompt without reading the rest.
        const m = seg === this.segment ? this.session.messageAt(index) : readSegments(this.session.path)[seg]?.messages[index];
        // Kept for next time (a prompt sent before they were kept as it was, or from the terminal).
        if (seg === this.segment && m?.role === "user") this.keepToolImages(m.content.filter((p): p is ImagePart => p.type === "image"));
        const pending = this.pendingPrompt;
        const parts = m?.role === "user" ? m.content : pending && pending.seg === seg && pending.index === index ? (pending.attachments ?? []) : undefined;
        if (!parts) throw new RpcError("That prompt is no longer in the conversation.", "not_found");
        return toWire(parts.filter((p): p is AttachedPart => p.type === "image")).images ?? [];
    }

    exportMarkdown(): string {
        const out: string[] = [`# ${this.session.title ?? "Session"} (${this.id})`, "", `- Directory: ${this.ws.cwd}`, `- Model: ${this.session.model ?? "?"}`, `- Exported: ${new Date().toISOString()}`, ""];
        for (const group of continuationGroups(this.session.messages)) {
            const msg = group[0]!;
            if (msg.role === "user") {
                const kind = msg.meta?.kind ?? "prompt";
                if (kind === "tool_results") {
                    for (const p of msg.content) if (p.type === "tool_result") out.push(`<details><summary>Result: ${p.toolName}${p.isError ? " (error)" : ""}</summary>`, "", "```", p.content.slice(0, 4000), "```", "</details>", "");
                    // A message the user steered with rides along with the results, with what was attached to it.
                    const steered = msg.content.flatMap((p) => (p.type === "text" && p.text.startsWith(STEERING) ? [p.text.slice(STEERING.length).trim()] : []));
                    const note = steered.length ? attachmentsNote(msg.content) : "";
                    if (steered.length) out.push("## User", "", ...steered, ...(note ? ["", `*${note}*`] : []), "");
                    continue;
                }
                const asked = askedText(msg);
                const t = asked ?? promptText(msg);
                const note = attachmentsNote(msg.content);
                if (t || note) out.push(asked !== undefined ? `## ${askedHeading(msg)}` : kind === "summary" ? "## Summary of earlier conversation" : "## User", "", ...(t ? [t] : []), ...(note ? [`*${note}*`] : []), "");
            } else {
                const t = group.map(textOf).join("").trim();
                if (t) out.push("## Assistant", "", t, "");
                for (const part of group) for (const p of part.content) if (p.type === "tool_call") out.push(`**${p.name}** \`${JSON.stringify(p.input).slice(0, 300)}\``, "");
            }
        }
        return redact(out.join("\n"));
    }

    // -----------------------------------------------------------------------
    // Background shells

    /** What the 2 s look at the background last saw: the shells' and delegated tasks' states (see syncShells). */
    private shellsSeen?: string;

    /**
     * The shells as the views show them, and the background list. `tick`: the 2 s look while one runs, which only has to
     * catch what nothing announces (a shell ending, a monitor's events): with none of that changed, it stops there.
     * In full each time, it was 12% of the server's CPU with 150 sessions each running a command (profiled).
     */
    private syncShells(tick = false) {
        const seen =
            [...this.toolState.shells.values()].map((s) => `${s.id}:${s.exitCode}:${s.monitor ? `${s.monitor.events}:${s.monitor.expiresAt}` : ""}`).join(",") +
            "|" +
            (this.agent?.delegatedTasks ?? []).map((t) => `${t.id}:${t.status}:${t.delivered}`).join(",");
        if (tick && seen === this.shellsSeen) return;
        this.shellsSeen = seen;
        const shells = [...this.toolState.shells.values()].map((s) => ({
            id: s.id,
            command: redact(s.command).slice(0, 300),
            running: s.exitCode === null,
            exitCode: s.exitCode,
            startedAt: s.startedAt,
            ...(s.monitor ? { monitor: { description: redact(s.monitor.description), events: s.monitor.events, expiresAt: s.monitor.expiresAt } } : {}),
        }));
        const same = JSON.stringify(shells) === JSON.stringify(this.view.state.shells);
        if (!same) this.setState({ shells });
        this.syncBackground();
        const running = shells.some((s) => s.running);
        if (running && !this.shellTimer) this.shellTimer = setInterval(() => this.syncShells(true), 2000);
        else if (!running && this.shellTimer) {
            clearInterval(this.shellTimer);
            this.shellTimer = undefined;
        }
    }

    /**
     * The session's background work as one list (src/agent/background.ts): kept in the session log, and
     * what's running (or stopped when Cavvy quit, until the agent's told) shown in the Background panel.
     */
    private syncBackground() {
        const bg = this.toolState.background;
        if (!bg || this.closed) return;
        this.engine.workChanged(this);
        const src = { delegated: this.agent?.delegatedTasks, shells: this.toolState.shells };
        // One that ended on its own is news, in this window or as a notification (the GUI decides which). Not with
        // the agentCli.liveSessions kill switch off: a delegated task's end is a transcript line then, as before.
        const news = bg.sync(src);
        if (this.settings().agentCli?.liveSessions !== false) for (const t of news) this.engine.notifyBackground(this, { ...t, label: redact(t.label).slice(0, 300) });
        const tasks = bg.shown(src).map((t) => ({ ...t, label: redact(t.label).slice(0, 300) }));
        if (JSON.stringify(tasks) !== JSON.stringify(this.view.state.backgroundTasks ?? [])) this.setState({ backgroundTasks: tasks });
        this.endAgentsGone(tasks);
    }

    /**
     * A sub-agent whose background task went with its CLI's process (it exited, or was stopped or restarted) before
     * the CLI said the agent ended: nothing of it runs any more, so its run is over too, stopped (#461 review).
     * Its calls still open never got a result.
     */
    private endAgentsGone(tasks: readonly BackgroundTaskInfo[]) {
        for (const t of tasks) {
            if (t.kind !== "agent" || t.status !== "stopped" || !(t.withProcess || t.lost) || !t.toolUseId) continue;
            const a = this.view.agents.find((x) => x.id === t.toolUseId && !x.replayed && (x.status === "running" || x.status === "waiting") && (t.endedAt === undefined || x.startedAt <= t.endedAt));
            if (!a) continue;
            for (const b of a.blocks) if (b.t === "tool" && (b.status === "running" || b.status === "streaming" || b.status === "queued" || b.status === "awaiting")) this.op({ op: "agent.block.patch", id: a.id, blockId: b.id, patch: { status: "error", summary: "Stopped with its process", progress: undefined } });
            this.agentEnded(a.id, "aborted");
        }
    }

    /** Restart the session's agent CLI process (/tasks restart): it didn't answer a stop, or new settings wait for its background work. */
    async restartCli(): Promise<void> {
        if (!(await this.agent?.restartBackend())) throw new RpcError("This session has no agent CLI process to restart.", "invalid");
        this.notice("Restarted the agent CLI's process. What it ran in the background was stopped.", "info");
        this.syncShells();
    }

    /** Stop background work from the panel or /tasks stop: these tasks, or every one running. How each went. */
    async stopBackground(ids?: string[], left = !ids): Promise<Record<string, BackgroundStop>> {
        const agent = this.agent;
        const stop = async () => {
            if (agent) return agent.stopBackground(ids, left);
            // No agent (no model yet): only its shells can be running.
            const results: Record<string, BackgroundStop> = {};
            for (const id of ids ?? [...this.toolState.shells.values()].filter((s) => s.exitCode === null).map((s) => s.id)) {
                const sh = this.toolState.shells.get(id);
                // One that already ended (or whose process is already gone) keeps its own outcome.
                results[id] = !sh ? "unknown" : sh.exitCode !== null || (await sh.kill()) === "gone" ? "ended" : "stopped";
            }
            // And what the user's own commands here left running.
            const ended = left ? await endLeftRunning(this.id).catch(() => []) : [];
            if (ended.length) this.notice(redact(leftNotice(ended)), "info");
            return results;
        };
        // The user's own stop: no notice when one it stopped ends (but one it couldn't stop ends as it ends).
        const asked = ids ?? (this.view.state.backgroundTasks ?? []).filter((t) => t.status === "running").map((t) => t.id);
        const bg = this.toolState.background;
        try {
            return bg ? await bg.userStop(asked, stop) : await stop();
        } finally {
            this.syncShells();
        }
    }

    /** The user cleared the finished tasks from the Background panel. */
    clearBackground() {
        this.toolState.background?.clearEnded();
        this.syncBackground();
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

    async killShell(shellId: string) {
        const sh = this.toolState.shells.get(shellId);
        if (!sh) throw new Error(`No background shell ${shellId}`);
        // Not one that already ended: it keeps its own outcome.
        if (sh.exitCode === null) this.toolState.background?.stoppedByUser([shellId]);
        // The agent may be counting on it to wake it: it hears it was stopped with the next message.
        if (sh.monitor && sh.exitCode === null) this.agent?.addReminder(stoppedMonitorNote(sh));
        await sh.kill();
        this.syncShells();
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
        if (this.needsAccount()) return "user";
        if (this.queued.length && !this.nextQueued()) return "user";
        return this.queued.length || this.goal.pending() ? "turn" : undefined;
    }

    /** Messages waiting to go after the turn. */
    get queuedCount(): number {
        return this.queued.length;
    }

    /** Nothing running, waiting for the user, or still to be delivered to the model: closing it loses nothing. */
    get idle(): boolean {
        return this.settled(true);
    }

    /** Idle, except that running monitors may be left out: they watch, and a commit needn't wait out their half hour. */
    private settled(monitors: boolean): boolean {
        if (this.busy || this.committing || this.nextQueued() || this.pending.size || this.switching || this.goal.pending()) return false;
        if ([...this.toolState.shells.values()].some((s) => s.exitCode === null && (monitors || !s.monitor))) return false;
        // What an agent CLI runs in the background (Claude Code's sub-agents, shells, monitors): closing the session would stop it.
        if ((this.agent?.backgroundTasks() ?? []).some((t) => t.status === "running" && (monitors || t.kind !== "monitor"))) return false;
        // One that ended with its report still to be told doesn't count: the session's log keeps that (Session.heldReports).
        return !this.delegating;
    }

    /** Tasks it delegated are running, whether or not a turn is. */
    get delegating(): boolean {
        return (this.agent?.delegatedTasks ?? []).some((t) => t.status === "running");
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
        this.lastLent = Date.now();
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
            return await agent.runLent(tool, input, signal);
        } finally {
            this.lending--;
            this.lastLent = Date.now();
        }
    }

    /** Closed with its turn still stopping: its agent may still save files' history as it does (Engine.unload). */
    closedMidTurn = false;

    /** SessionEnd hooks and background shells, when the server stops or the session is closed. */
    async close() {
        this.schedules.dispose();
        this.goal.dispose();
        this.idleCompact.disarm();
        this.abort?.abort();
        this.commitAbort?.abort();
        this.titleAbort?.abort();
        this.cancelInteractions();
        this.toolState.secrets?.clear();
        this.signIns.dispose();
        clearTimeout(this.replyTimer);
        stopWatchers(this.toolState);
        this.toolState.wakes?.dispose();
        if (this.shellTimer) clearInterval(this.shellTimer);
        clearTimeout(this.findForget);
        this.flush();
        // What's still going (a turn being interrupted, sub-agents delegated past their turn) as far as it got.
        // How it ends is written too, if that's before the session is let go of.
        this.syncSteps(true);
        this.closed = true;
        // Delegated tasks still running stop with the session.
        // Commit cancellation kills its process group and removes the index lock.
        // Wait for that bounded cleanup, including reconciliation if HEAD advanced.
        const commit = this.commitDone?.catch(() => undefined);
        const ending = Promise.all([
            this.ws.absent ? undefined : this.hook("SessionEnd", { reason: "exit" }, AbortSignal.timeout(5000)),
            // Its live CLI processes too, and what they run in the background.
            this.agent?.dispose(),
            killAllShells({ state: this.toolState }),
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
            this.agent?.placeAsked(true);
            this.session.release();
            // Nothing more of it is saved: whatever still reaches the session for a while doesn't keep this with it.
            this.session.onSaving = undefined;
            // Its turns, for the next time it's opened (turn-store.ts): written once nothing more is (letting the
            // session go may note when it last worked). The logs as they are now, before another process can take
            // the session up: its index isn't written if they've changed by then.
            const logs = (this.store ?? TurnStore.of(this.session.path, this.id, [this.session.path, this.ui.path])).stamps();
            await this.saveTurns(logs);
        }
    }
}

/** The browser profile a server's sessions use on this Mac: its name, and when this entry for it was added. */
export function lentProfile(server: string): string {
    const added = getServer(server)?.addedAt;
    return added ? `server:${server}:${added}` : `server:${server}`;
}
