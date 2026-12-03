// Which dialogs and popovers are open, and how the window is laid out.

import { batch, createSignal } from "solid-js";
import type { ArchiveOffer } from "@shared/protocol";
import type { ReviewScope } from "./changes";
import { coversConversation, INSPECTOR_DEFAULT, type Held, type WindowLayout } from "../lib/layout";
import type { InspectorPane } from "../lib/inspector";
import type { Rpc } from "../lib/rpc";
import type { Attachment } from "../lib/attachments";

export type SettingsTab = "general" | "appearance" | "providers" | "plugins" | "usage" | "shortcuts" | "about";

export const [paletteOpen, setPaletteOpen] = createSignal(false);
export const [settingsTab, setSettingsTab] = createSignal<SettingsTab | undefined>();
/**
 * The GitHub page (components/github, docs/pull-requests.md): a project's pull requests and issues, over the session
 * as Settings is. `sessionId`: the session it was opened from (its machine's gh). `number`: the one open; none, the list.
 */
export interface GithubPlace {
    cwd: string;
    sessionId?: string;
    /** Opened from Home, with no session: the folder is on Home's machine. */
    home?: boolean;
    kind: "pr" | "issue";
    number?: number;
    /** A pull request's tab. */
    tab?: "conversation" | "files" | "checks" | "guide";
    /** New issue, in the place of the one open. */
    create?: boolean;
    /** "owner/name", when it isn't the one the folder opens on. */
    repo?: string;
    /** Open pull request…: the box that takes #123 or a URL. */
    ask?: boolean;
}
const GITHUB_KEY = "cavvy.github";
/** The page as it was before the window loaded again (a reload mid-review comes back to the pull request). */
function savedGithub(): GithubPlace | undefined {
    try {
        const was = JSON.parse(sessionStorage.getItem(GITHUB_KEY) ?? "null") as GithubPlace | null;
        return was && typeof was.cwd === "string" && (was.kind === "pr" || was.kind === "issue") ? { ...was, ask: undefined } : undefined;
    } catch {
        return undefined;
    }
}
const [githubPlace, setGithubPlace] = createSignal<GithubPlace | undefined>(savedGithub());
export const githubPage = githubPlace;
/** The list the page was last on, in this window: where the sidebar's button opens it. */
let githubLast: GithubPlace["kind"] = githubPlace()?.kind ?? "pr";
export const lastGithubKind = () => githubLast;
export function setGithubPage(to: GithubPlace | undefined | ((was: GithubPlace | undefined) => GithubPlace | undefined)) {
    const next = setGithubPlace(to);
    if (next) githubLast = next.kind;
    try {
        if (next) sessionStorage.setItem(GITHUB_KEY, JSON.stringify(next));
        else sessionStorage.removeItem(GITHUB_KEY);
    } catch { /* private mode: not kept over a reload */ }
}
/** The session area is covered: by Settings, or by the GitHub page. What's under it stays mounted (lib/cover.ts). */
export const covered = () => Boolean(settingsTab() || githubPlace());
/** Back to the session (or Home): Settings and the GitHub page both close. */
export const uncover = () => batch(() => {
    setSettingsTab(undefined);
    setGithubPage(undefined);
});
/** "Add account…" in the model picker: the CLI provider whose new-account form Settings → Providers opens. */
export const [addAccountFor, setAddAccountFor] = createSignal<string | undefined>();
export const [rewindOpen, setRewindOpen] = createSignal(false);
const [rewindTargetAt, setRewindTargetAt] = createSignal<number | undefined>();
/** A prompt to preselect when the rewind dialog opens (from a message's rewind button). */
export const rewindTarget = { get: rewindTargetAt, set: setRewindTargetAt };
/**
 * An image the viewer can show. `full`: the whole image, as a URL that's cheap
 * to set (an object URL, or a small data: URL), or as base64 it makes an object
 * URL of. `preview`: already decoded (a thumbnail, or the transcript's own),
 * shown at once and until `full` is. `size`: its pixels, where they're known.
 */
export type ViewerImage = { name: string; full: string | { mediaType: string; data: string }; preview?: string; size?: { width: number; height: number } };
/** The image shown full size over everything, the others it steps to (a prompt's, a reply's, the composer's), and what it was opened from. */
export const [viewedImage, setViewedImage] = createSignal<{ images: ViewerImage[]; index: number; from?: Element } | undefined>();
/** The branch dialog (GitBranches.tsx) for a folder; `sessionId`: the session it was opened from (its machine's). */
/** `kind: "pr"`: work on a pull request; `start` checks out the one `query` names at once. */
export const [gitDialog, setGitDialog] = createSignal<{ kind: "branch" | "pr"; cwd: string; sessionId?: string; query?: string; start?: boolean } | undefined>();
/** The chunk with the branch chip and dialogs; `open`: one of its dialogs, for the session in front or Home. */
export const gitModule = () => import("../components/GitBranches");
export const openGit = (open: "openBranches" | "openPullRequests") => void gitModule().then((m) => m[open]());
/** The files the review pane listed when Commit was clicked; the Commit dialog picks from them. */
export const [commitRequest, setCommitRequest] = createSignal<{ id: string; paths?: string[] } | undefined>();
/** The browser's folder picker; `then` gets undefined when it's cancelled. */
/** `link`: the machine whose folders it shows, when that isn't the window's (Home on another machine). */
export const [folderPickerOpen, setFolderPickerOpen] = createSignal<{ then: (path: string | undefined) => void; title?: string; action?: string; start?: string; link?: Rpc } | undefined>();
/** The MCP servers dialog, and the server to show first. */
export const [mcpOpen, setMcpOpen] = createSignal<{ focus?: string } | undefined>();
/**
 * Home's first paint waits, transparent, for what it shows (Home.tsx), so it's drawn once and nothing moves after it.
 * Once it's shown, never held again in the page's life.
 */
export const [homeHeld, setHomeHeld] = createSignal(true);
/** Recently deleted: the trashed sessions, with Restore. */
export const [deletedOpen, setDeletedOpen] = createSignal(false);
/** Opened from the keyboard or a slash command; the composer's pickers watch these. */
export const [modelPickerOpen, setModelPickerOpen] = createSignal(false);
export const [modePickerOpen, setModePickerOpen] = createSignal(false);
/** The composer's context card (/context opens it). */
export const [contextCardOpen, setContextCardOpen] = createSignal(false);
/** Setup must be visible; an overlay opened during checkout leaves it for a manual run. */
export const setupObscured = () => Boolean(covered() || paletteOpen() || rewindOpen() || commitRequest() || folderPickerOpen() || mcpOpen() || modelPickerOpen() || modePickerOpen() || contextCardOpen());
/** Where a window that's about to load again on another machine leaves its side panel's tab (lib/machines.ts). */
export const PANE_KEY = "cavvy.pane";
/** The tab the window was on before it went to another machine, once. */
function carriedPane(): InspectorPane {
    try {
        const was = sessionStorage.getItem(PANE_KEY);
        sessionStorage.removeItem(PANE_KEY);
        return was === "agents" || was === "commands" || was === "browser" || was === "simulator" ? was : "agents";
    } catch {
        return "agents";
    }
}
/** The side panel's pane, kept while the app runs and when the window goes to another machine. Changes isn't one: its icon opens the diff reader. */
export const [inspectorPane, setInspectorPane] = createSignal<InspectorPane>(carriedPane());
/** The sub-agent the main view shows (an AgentRun id); none for the session itself. */
export const [agentFocus, setAgentFocus] = createSignal<string | undefined>();
/** The review pane docked on the right, and the file (and view) it opens on. */
/** `token`: the file's handle when its name was shown redacted (GitFileDiff.pathToken); `path` stays the name shown. */
/** `worktree`: another worktree of the session's repository, looked at on its branch (a turn's card naming where it worked). */
/** `file`: the file viewer in its place instead (components/FileViewer.tsx), on a file of the session's (at `line`). */
/** `back`: the diff reader the viewer was opened over, shown again when it closes (closeReview). */
type ReviewTarget = { path?: string; token?: string; scope?: ReviewScope; turnId?: number; worktree?: string };
export const [review, setReview] = createSignal<(ReviewTarget & { file?: { path: string; line?: number }; back?: ReviewTarget }) | undefined>();
/** Close the diff reader, or the file viewer: back to the diff reader it was opened over, if it was. */
export const closeReview = () => setReview((r) => (r?.file ? r.back : undefined));
/** Bumped to ask the composer to take focus. */
export const [focusComposer, setFocusComposer] = createSignal(0);
export const requestComposerFocus = () => setFocusComposer((n) => n + 1);
/**
 * The session whose side chat was just asked for (/btw, or a question typed into its empty tab): its box takes the
 * keyboard once it's shown (SideChatPane), and only then; opening a session that has one leaves it with the session.
 */
export const [askSideChat, setAskSideChat] = createSignal<string | undefined>(undefined, { equals: false });
/** For a session's composer (Home's: no `sessionId`) to take and focus: text to add at its end, or an attachment made against its list. */
export const [composerAdd, setComposerAdd] = createSignal<{ sessionId?: string; text?: string; attach?: (list: readonly Attachment[]) => Attachment }>();

/**
 * A plan of a session's, open in a dialog: to read it, save it, or carry it out
 * in a new worktree. `planId` is PlanInfo.id (the latest plan when omitted).
 */
export const [planDialog, setPlanDialog] = createSignal<{ kind: "view" | "save" | "worktree"; sessionId: string; planId?: string } | undefined>();
/** Archiving a session that works in a managed worktree: whether to remove the worktree too. */
export const [archiveRequest, setArchiveRequest] = createSignal<{ id: string; title: string; offer: ArchiveOffer } | undefined>();

/** Bottom panel; hiding it keeps its shells running. */
export const [terminalOpen, setTerminalOpen] = createSignal(false);
/** The sidebar holds its rows still under the pointer (components/Sidebar.tsx): not for a change that says so here. */
export const [railFree, setRailFree] = createSignal(false);
export const freeRail = () => { setRailFree(true); queueMicrotask(() => setRailFree(false)); };

/** The models Home's next prompt goes to, each in a worktree of its own (Compare in the model picker); undefined while that's off. */
export const [comparePicks, setComparePicks] = createSignal<string[] | undefined>();
/** A worktree's setup run: the server's single-use ticket, the tab's name, and the command for its tooltip. */
export interface SetupRun { ticket: string; label: string; command: string }

/**
 * Set by state/split.ts. `leave`: `id` leaves the screen (archived); in a split only its pane closes. True when it was
 * in one. `closeBesideReader`: the side panel closed while the other session's diff reader held it open; true if it did.
 */
export const splitActions: { leave?: (id: string) => boolean; closeBesideReader?: () => boolean } = {};

/**
 * An account's sign-in tab (Settings) is showing, on the machine whose terminal panel has it (`on`, as App.tsx's panels
 * name them): that terminal shows though a session of another machine is in view, until another session or Home is.
 */
export const [terminalLogin, setTerminalLogin] = createSignal<false | { on: string | undefined }>(false);

/** A sign-in or install for the terminal on the user's own computer, in a window on a server (Settings → Providers). */
export interface HomeLogin {
    provider: string;
    accountId: string;
    name: string;
    /** One of the user's servers, reached from their computer, as in a window there. */
    server?: string;
    install?: boolean;
}
/** Asked for and not yet opened: the user's computer's terminal panel opens it once it's ready (TerminalPanel.tsx). */
export const [homeLogin, setHomeLogin] = createSignal<HomeLogin>();

/** Set while the terminal panel is mounted: opens it on a new tab that runs a project script there (`setup`: a new worktree's setup run). */
export const terminalActions: {
    /** A sign-in on a server ended in a terminal here: what shows that server follows (state/servers.ts, which sets this). */
    serverSignedIn?: (server: string) => void;
    /** A sign-in on a machine other than the window's ended: what shows its accounts reads them again (state/servers.ts). */
    accountsChanged?: () => void;
    /** In a window on a server: `ask` in a terminal on the user's own computer, its panel made if there's none (App.tsx). */
    loginOnHome?: (ask: HomeLogin) => void;
    /** `server`: the sign-in is that CLI's on one of the user's servers, in a terminal here. */
    loginAccount?: (provider: string, accountId: string, name: string, server?: string) => void;
    /** Installs an agent CLI on this machine or a server, in a terminal tab (CliInfo.installCommand). */
    installCli?: (provider: string, name: string, server?: string) => void;
    runScript?: (cwd: string, script: { id: string; name: string }, setup?: SetupRun) => void;
    /** A new tab with a sign-in card's command typed in, for the user to run. False when no tab could open. */
    signIn?: (sessionId: string, interactionId: string) => boolean;
} = {};

/**
 * The find bar over the conversation (⌘F), what it looks for, and a bump to take focus again. Opening it
 * (and a ⌘K jump to a message, which opens it) closes a diff reader filling the sheet over the conversation.
 */
export const [findOpen, setFindOpen] = createSignal(false);
export const [findQuery, setFindQuery] = createSignal("");
export const [findFocus, setFindFocus] = createSignal(0);
export const openFind = () => {
    if (coversConversation(shellLayout())) batch(() => (setReview(undefined), setPanelFull(false)));
    setFindOpen(true);
    setFindFocus((n) => n + 1);
};
/** The row holding the match being shown: rows folded around it open for it. */
export const [findReveal, setFindReveal] = createSignal<{ turnId: string; part: string } | undefined>();
/** A message to show once its session is open (a ⌘K hit): where it is, and what was searched. */
export const [jumpTarget, setJumpTarget] = createSignal<{ sessionId: string; seg: number; index: number; role: "user" | "assistant"; query: string } | undefined>();

/** The rail's drawer, open over the sheet in narrow windows (lib/layout.ts: below 900px the rail doesn't dock). */
export const [railOpen, setRailOpen] = createSignal(false);
/** The terminal fills the whole sheet (the conversation and inspector wait behind it). */
export const [terminalMax, setTerminalMax] = createSignal(false);
/** The terminal panel is showing (open, and with a tab for this project), as the panel decides. */
export const [terminalShown, setTerminalShown] = createSignal(false);
/** The composer dock's height, requests included: a floating inspector ends above it. */
export const [dockHeight, setDockHeight] = createSignal(0);
/** Each shown view's dock (components/Panes.tsx, Agents.tsx), by a key of its own: two side by side in a split. */
const docks = new Map<object, number>();
/** A view's dock measured at `h`, or gone (undefined): dockHeight is the tallest (a diff reader filling the sheet spans both panes). */
export function paneDock(key: object, h: number | undefined) {
    if (h === undefined) docks.delete(key);
    else docks.set(key, h);
    setDockHeight(docks.size ? Math.max(...docks.values()) : 0);
}
/** Until when the dock's next change of height is the composer opening or closing its large size: the conversation glides with it. */
let dockGlideUntil = -Infinity;
/** The composer is about to open or close its large size (Composer.tsx). */
export const glideDock = () => { dockGlideUntil = performance.now() + 100; };
/** The dock's change of height is the composer's large size opening or closing, once (Transcript.tsx). */
export const takeDockGlide = () => {
    const glides = performance.now() < dockGlideUntil;
    dockGlideUntil = -Infinity;
    return glides;
};
/** The diff reader shows changes side by side, at the width the panel has (full screen gives it room). Kept while the app runs. */
export const [reviewSplit, setReviewSplit] = createSignal(false);
/** The side panel (or the diff reader in it) fills the sheet, from the sidebar to the window's edge. Off when it closes. */
export const [panelFull, setPanelFull] = createSignal(false);
/** The inspector's width (its resizer), when it isn't the diff reader. */
export const [inspectorWidth, setInspectorWidth] = createSignal(INSPECTOR_DEFAULT);

/**
 * Sizes being dragged (lib/drag.ts), shown until the release saves them to the preferences (or
 * to inspectorWidth): the rail's width, the inspector's, the diff reader's, the terminal's height.
 */
export const [railDrag, setRailDrag] = createSignal<number>();
export const [inspectorDrag, setInspectorDrag] = createSignal<number>();
export const [reviewDrag, setReviewDrag] = createSignal<number>();
export const [terminalDrag, setTerminalDrag] = createSignal<number>();

/** The window's layout, kept by the shell (App.tsx) from lib/layout.ts's rules. */
export const [shellLayout, setShellLayout] = createSignal<WindowLayout>({
    railMode: "dock",
    railShown: true,
    sheet: { w: 0, h: 0 },
    column: { w: 0, h: 0 },
    inspector: { open: false, mode: "dock", width: INSPECTOR_DEFAULT, short: false, bottom: 0, full: false },
    terminal: { shown: false, height: 0, maximized: false, most: 0 },
});

/** The sizes held while the panels slide open or shut (lib/layout.ts heldSizes), and the slide; undefined at rest. */
export const [panelHold, setPanelHold] = createSignal<Held & { slide: Animation }>();

/**
 * A floating inspector is docking where it is (the sidebar was hidden, or the window widened, and it now fits beside
 * the conversation): until the slide that opens its column is over, it's drawn in the column's place (shell.css).
 */
export const [inspectorDocking, setInspectorDocking] = createSignal(false);

/**
 * The window's tracks are about to slide, or are sliding (App.tsx LayoutKeeper): true from the update that changes
 * them, before the browser has seen it, so what's placed from a size that changes with them can ease with them
 * (home.css), and not on any other change of that size (the window resized, an edge dragged).
 */
export const [tracksSliding, setTracksSliding] = createSignal(false);

/**
 * The conversation column's height as --column-h, for the few boxes sized by it (what `cqh` measured when
 * the column was a query container: shell.css). Set on each of them, not inherited from the column.
 */
export const columnHeight = () => (shellLayout().column.h ? `${shellLayout().column.h}px` : undefined);
