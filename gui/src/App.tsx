import { RenderBoundary } from "./components/ui/ErrorBoundary";
import { watchCodeMetrics } from "./lib/code-metrics";
import { batch, createEffect, createMemo, createSignal, For, lazy, Match, on, onCleanup, onMount, Show, Switch, untrack, type JSX } from "solid-js";
import { Unplug } from "lucide-solid";
import { ErrorCards } from "./components/ErrorCards";
import { activate, app, attentionCount, awayUnopened, themeEvents, connFor, connNote, handleFor, homeOn, linkedMachine, machineLink, problemFor, reportError, restoreActiveSession, rpc, rpcFor, serversUi, type SessionHandle } from "./state/app";
import { tabMachines } from "./lib/terminal";
import type { Rpc } from "./lib/rpc";
import { cycleSession, far, interrupt, newSession, openReview, togglePanel, toggleSidebar } from "./state/actions";
import { prefs, setPrefs } from "./state/prefs";
import { agentFocus, closeReview, dockHeight, inspectorDrag, inspectorWidth, paletteOpen, railDrag, railOpen, requestComposerFocus, review, reviewDrag, panelFull, setPanelFull, setAgentFocus, setInspectorDrag, setInspectorWidth, setModelPickerOpen, setPaletteOpen, setRailOpen, setReview, setSettingsTab, setShellLayout, settingsTab, shellLayout, terminalDrag, terminalMax, terminalShown, setTerminalShown, panelHold, setPanelHold, inspectorDocking, setInspectorDocking, tracksSliding, setTracksSliding } from "./state/ui";
import { electron, isDesktop, isElectron, isTauri, machine, os, windowCommand, type QuitAsk } from "./lib/platform";
import { installWindowDrag } from "./lib/window-drag";

/** Loaded with the first theme chosen: a window with none carries none of it. */
const ThemeBackdrop = lazy(themeEvents);
import { canStop } from "./lib/session-status";
import { actionOf, setEnterSends } from "./state/keybindings";
import { clampInspectorWidth, closesOnShrink, columnSteps, conversationLeast, docksInPlace, heldSizes, requestCloses, tracks, COLUMN_NARROW, COLUMN_SHORT, INSPECTOR_DEFAULT, INSPECTOR_MOVES, windowLayout } from "./lib/layout";
import { asideFocused, besideReads, focusMoved, prune, restoreSplit, split, splitIds } from "./state/split";
import { warmUp } from "./lib/highlight";
import { warmMarkdown } from "./lib/markdown";
import { frameDrag } from "./lib/drag";
import { skipCovered } from "./lib/cover";
import { preloadProjectMenu, Sidebar } from "./components/Sidebar";
import { deleteOpen, Header, RailButtons } from "./components/Header";
import { Panes } from "./components/Panes";
import { AgentView } from "./components/Agents";
import { ReviewRail, RightPanel } from "./components/RightPanel";
import { preloadTerminal, TerminalPanel, terminalOpenedEarly } from "./components/TerminalPanel";
import { covered, githubPage, setGithubPage, uncover, openFind, terminalLogin, setTerminalLogin, setHomeLogin, terminalActions, terminalOpen, setTerminalOpen, mcpOpen, planDialog, rewindOpen, viewedImage, commitRequest, archiveRequest, folderPickerOpen, deletedOpen, gitDialog, gitModule, openGit } from "./state/ui";
import { Home } from "./components/Home";
import { TrustDialog } from "./components/TrustDialog";
import { RunSheet } from "./components/RunSheet";
import { Mark, Spinner } from "./components/ui/bits";

function Disconnected() {
    // On a server, what's being reached is that server, through this computer's own Cavvy.
    if (machine) return <div class="splash" ref={(el) => void serversUi().then((m) => m.mountCover(el, () => rpc.reconnectNow()), reportError)} />;
    return (
        <div class="splash">
            <div class="splash-body">
                <Switch
                    fallback={
                        <>
                            <Mark size={40} />
                            <p class="splash-text splash-line" role="status">
                                <Spinner size={13} />
                                <span>{app.conn === "reconnecting" ? "Reconnecting to Cavvy server…" : "Starting…"}</span>
                            </p>
                            <button type="button" class="btn" onClick={() => rpc.reconnectNow()}>
                                Reconnect now
                            </button>
                        </>
                    }
                >
                    <Match when={app.conn === "unauthorized"}>
                        <Mark size={40} />
                        <h1 class="splash-title">Open Cavvy from your terminal</h1>
                        <p class="splash-text">
                            Run <code>cavvy gui</code> and use the link it opens or prints.
                        </p>
                    </Match>
                    <Match when={app.conn === "unavailable"}>
                        <Unplug size={32} class="splash-glyph" />
                        <h1 class="splash-title">Can't reach Cavvy server</h1>
                        <Show
                            when={isDesktop}
                            fallback={
                                <p class="splash-text splash-line">
                                    <Spinner size={13} />
                                    <span>
                                        Is <code>cavvy gui</code> still running? Still trying to reconnect…
                                    </span>
                                </p>
                            }
                        >
                            <p class="splash-text">The background process stopped. Quit and reopen the app.</p>
                        </Show>
                        <button type="button" class="btn" onClick={() => rpc.reconnectNow()}>
                            Reconnect now
                        </button>
                    </Match>
                </Switch>
            </div>
        </div>
    );
}

/** The docked inspector's left edge: drag (or arrow keys) to resize; double-click for the default. */
function InspectorResizer() {
    const [dragging, setDragging] = createSignal(false);
    const clamp = (w: number) => clampInspectorWidth(w, shellLayout().sheet.w, conversationLeast(Boolean(split())));
    const set = (w: number) => setInspectorWidth(clamp(w));
    /** Ends the drag under way, if any: on release, and when the handle goes away in the middle of one. */
    let stop: (() => void) | undefined;
    onCleanup(() => stop?.());
    const start = (e: PointerEvent) => {
        if (e.button !== 0) return;
        e.preventDefault();
        stop?.();
        const target = e.currentTarget as HTMLElement;
        target.setPointerCapture(e.pointerId);
        const x = e.clientX;
        const from = shellLayout().inspector.width;
        setDragging(true);
        document.body.classList.add("resizing");
        // Shown once a frame, saved (inspectorWidth, and so localStorage) on release.
        const drag = frameDrag({
            show: setInspectorDrag,
            commit: (w) => batch(() => {
                if (w !== undefined) setInspectorWidth(w);
                setInspectorDrag(undefined);
            }),
        });
        const move = (ev: PointerEvent) => drag.move(clamp(from - (ev.clientX - x)));
        const end = () => {
            stop = undefined;
            drag.end();
            setDragging(false);
            document.body.classList.remove("resizing");
            target.removeEventListener("pointermove", move);
            target.removeEventListener("lostpointercapture", end);
        };
        stop = end;
        target.addEventListener("pointermove", move);
        target.addEventListener("lostpointercapture", end);
    };
    return (
        <div
            class={`insp-resizer ${dragging() ? "drag" : ""}`}
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize side panel"
            aria-valuenow={shellLayout().inspector.width}
            tabIndex={0}
            onPointerDown={start}
            onDblClick={() => set(INSPECTOR_DEFAULT)}
            onKeyDown={(e) => {
                if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
                e.preventDefault();
                set(shellLayout().inspector.width + (e.key === "ArrowLeft" ? 24 : -24));
            }}
        />
    );
}

const INSPECTOR_KEY = "cavvy.inspectorWidth";

/**
 * The desktop app's browser pages (components/BrowserHostLayer.tsx, and what keeps them placed and the keyboard out
 * of them): loaded only there, as the app starts, well before anything can open a tab.
 */
const [HostLayer, setHostLayer] = createSignal<() => JSX.Element>();
if (isElectron) void import("./components/BrowserHostLayer").then((m) => setHostLayer(() => m.BrowserHostLayer), reportError);

/** The transitions running on these elements (the first found for each selector) of the properties `moves` says. */
function moving(selectors: string[], moves: (property: string) => boolean): Animation[] {
    return selectors.flatMap((s) => document.querySelector(s)?.getAnimations() ?? []).filter((a) => a instanceof CSSTransition && moves(a.transitionProperty));
}

/** The window's tracks sliding now (shell.css): none when an edge is dragged, motion is off, or nothing changed. */
function slides(): Animation[] {
    return moving([".win", ".sheet"], (p) => p.startsWith("grid-template"));
}

/**
 * Keeps the window's layout (lib/layout.ts) for the window's size and what's open: the rail docked
 * or a drawer, the inspector docked or floating, the terminal's row. Draws nothing.
 * `panel`/`review`: the inspector's two contents are showing.
 */
function LayoutKeeper(p: { panel: boolean; review: boolean }) {
    const size = () => ({ w: window.innerWidth, h: window.innerHeight });
    const [win, setWin] = createSignal(size());
    try {
        const saved = Number(localStorage.getItem(INSPECTOR_KEY));
        if (saved) setInspectorWidth(saved);
    } catch { /* private mode: the default width */ }
    onMount(() => {
        onCleanup(watchCodeMetrics());
        const resized = () => setWin(size());
        window.addEventListener("resize", resized);
        onCleanup(() => window.removeEventListener("resize", resized));
    });
    createEffect(on(inspectorWidth, (w) => {
        try { localStorage.setItem(INSPECTOR_KEY, String(w)); } catch { /* private mode */ }
    }, { defer: true }));

    // A size being dragged shows in place of the saved one until the release saves it.
    const layout = createMemo(() => windowLayout({
        win: win(),
        rail: prefs.sidebar,
        railOpen: railOpen(),
        railWidth: railDrag() ?? prefs.sidebarWidth,
        panel: p.panel,
        review: p.review,
        full: panelFull(),
        reviewBase: reviewDrag() ?? prefs.reviewWidth,
        inspectorWidth: inspectorDrag() ?? inspectorWidth(),
        terminalShown: terminalShown(),
        terminalPreferred: terminalDrag() ?? prefs.terminalHeight,
        terminalMax: terminalMax(),
        dock: dockHeight(),
        split: Boolean(split()),
    }));

    createEffect(() => setShellLayout(layout()));
    // A panel that closes leaves full screen: it opens again at its own width.
    createEffect(() => {
        if (!layout().inspector.open) setPanelFull(false);
    });

    // Opening or closing a panel slides the window's tracks (shell.css). Meanwhile the conversation and
    // the terminal hold one size (lib/layout.ts heldSizes): they're laid out as the slide starts and as it
    // ends, not on every frame of it.
    let slide = 0;
    const rest = () => {
        setPanelHold(undefined);
        setInspectorDocking(false);
        setTracksSliding(false);
    };
    createEffect(on(layout, (to, from) => {
        if (!from || tracks(to) === tracks(from)) {
            const held = panelHold();
            // The window resizing meanwhile: the slide goes on, to the new sizes.
            if (from && held) setPanelHold({ ...heldSizes(held, from, to), from: held.from, slide: held.slide });
            return;
        }
        const now = ++slide;
        // An open, floating inspector that now fits docks where it is, while its column opens under it.
        setInspectorDocking(docksInPlace(from, to));
        setTracksSliding(true);
        // Once the tracks' new sizes are in the DOM (this update's render), their transitions have begun.
        queueMicrotask(() => {
            if (slide !== now) return;
            const sliding = slides();
            if (!sliding.length) return rest();
            setPanelHold({ ...heldSizes(panelHold(), from, to), slide: sliding[0]! });
            // A slide cut short by another one hands the hold on to it.
            void Promise.allSettled(sliding.map((a) => a.finished)).then(() => { if (slide === now) rest(); });
        });
    }));

    // Shrinking the window past the docking point closes a docked inspector (the diff reader fills the sheet instead).
    // Not a second session coming beside the first: the panel you had open stays, floating if it no longer fits.
    createEffect(on([() => layout().inspector.mode, () => Boolean(split())] as const, ([mode, splitNow], was) => {
        if (was && was[1] === splitNow && closesOnShrink(was[0], mode, prefs.panel, p.review)) setPrefs("panel", false);
    }));
    // A request arriving closes a floating inspector too short to sit above it.
    let cleared: string | undefined;
    let wasOpen = false;
    let asked: string | undefined;
    createEffect(() => {
        const asks = handleFor(app.activeId)?.view.state.interactions ?? [];
        const request = asks.length ? `${app.activeId}:${asks.map((a) => a.id).join(",")}` : undefined;
        const { mode, short } = layout().inspector;
        const open = p.panel || p.review;
        // A new request leaves full screen, which covers the composer it shows over; the panel stays open.
        if (request && request !== asked && untrack(panelFull)) setPanelFull(false);
        asked = request;
        const next = requestCloses(cleared, wasOpen, { request, mode, short, open });
        cleared = next.cleared;
        wasOpen = open && !next.close;
        if (!next.close) return;
        setPrefs("panel", false);
        setReview(undefined);
    });
    // The rail's drawer closes when the rail docks, and on going somewhere else.
    createEffect(() => {
        if (layout().railMode === "dock") setRailOpen(false);
    });
    createEffect(on([() => app.activeId, settingsTab], () => setRailOpen(false), { defer: true }));
    return null;
}

function Reconnecting() {
    return (
        <>
            {/* The window's own connection, or the one the session on screen is shown over (another machine's). */}
            <Show when={app.conn !== "open" || connFor(app.activeId) !== "open"}>
                <div class="banner" role="status">
                    <Show
                        when={app.conn === "open" && problemFor(app.activeId)}
                        fallback={
                            <>
                                <Spinner size={12} /> {(app.conn !== "open" && connNote()) || "Not connected"} · Reconnecting…
                                <button class="link-btn" onClick={() => (app.conn !== "open" ? rpc : rpcFor(app.activeId)).reconnectNow()}>
                                    Reconnect now
                                </button>
                            </>
                        }
                    >
                        {(issue) => (
                            <>
                                {/* Tried again by itself; or that machine needs the user's word (its key, an update, starting it), asked there. */}
                                <Show when={issue().status === "failed"}><Spinner size={12} /></Show> {issue().message}
                                <Show
                                    when={issue().status !== "failed"}
                                    fallback={<button class="link-btn" onClick={() => rpcFor(app.activeId).reconnectNow()}>Reconnect now</button>}
                                >
                                    <button class="link-btn" onClick={() => void serversUi().then((m) => m.switchMachine(issue().machine || undefined, app.activeId), reportError)}>
                                        Go to {issue().machine}
                                    </button>
                                </Show>
                            </>
                        )}
                    </Show>
                </div>
            </Show>
            <Show when={app.conn === "open" && app.slowRequest}>
                <div class="banner" role="status">
                    The server is taking a while…
                </div>
            </Show>
        </>
    );
}

/**
 * Settings and what only it shows (plugins, usage, accounts): a chunk of their own, not loaded before anything is on
 * screen. Fetched once the window is idle after it opens (App), so opening Settings is as quick as when it came with it.
 */
const settingsModule = () => import("./components/Settings");
const SettingsNav = lazy(() => settingsModule().then((m) => ({ default: m.SettingsNav })));
const SettingsPage = lazy(() => settingsModule().then((m) => ({ default: m.SettingsPage })));
/** The GitHub page (pull requests and issues, components/github): a chunk of its own, fetched at idle like Settings. */
const GitHubPage = lazy(() => import("./components/github/GitHubPage").then((m) => ({ default: m.GitHubPage })));
/** The command palette: shown on its key, not with the window. */
const CommandPalette = lazy(() => import("./components/CommandPalette").then((m) => ({ default: m.CommandPalette })));
/** The diff reader: shown when a diff is opened, not with the window. */
const reviewModule = () => import("./components/ReviewPane");
const ReviewPane = lazy(() => reviewModule().then((m) => ({ default: m.ReviewPane })));
/** Dialogs opened now and then (MCP servers, a plan): chunks of their own, fetched at idle like Settings. */
const mcpModule = () => import("./components/McpDialog");
const McpDialog = lazy(() => mcpModule().then((m) => ({ default: m.McpDialog })));
const planModule = () => import("./components/PlanDialogs");
const PlanDialogs = lazy(() => planModule().then((m) => ({ default: m.PlanDialogs })));
const ArchiveDialog = lazy(() => import("./components/ArchiveDialog").then((m) => ({ default: m.ArchiveDialog })));
const RewindDialog = lazy(() => import("./components/RewindDialog").then((m) => ({ default: m.RewindDialog })));
const ImageViewer = lazy(() => import("./components/ImageViewer").then((m) => ({ default: m.ImageViewer })));
const CommitDialog = lazy(() => import("./components/CommitDialog").then((m) => ({ default: m.CommitDialog })));
const RecentlyDeleted = lazy(() => import("./components/RecentlyDeleted").then((m) => ({ default: m.RecentlyDeleted })));
const GitDialogs = lazy(() => gitModule().then((m) => ({ default: m.GitDialogs })));
const FolderPicker = lazy(() => import("./components/FolderPicker").then((m) => ({ default: m.FolderPicker })));
const QuitDialog = lazy(() => import("./components/QuitDialog").then((m) => ({ default: m.QuitDialog })));

export function App() {
    /** Go to file or Search in project (FileFinder.tsx, in the reader's chunk); the same again closes it. */
    const openFinder = (mode: "files" | "search") => void reviewModule().then((m) => m.openFinder(mode));

    // A terminal panel for each machine whose sessions the window has shown, each with its own shells there: a session
    // of another machine's opens its terminal on that machine, over the connection its session is shown over.
    /** The machine of what's in view and the connection to it; "pending" while another machine's session is opening. */
    const terminalAt = (): { on: string | undefined; link?: Rpc } | "pending" => {
        const id = app.activeId;
        if (id === undefined) {
            const on = homeOn();
            return on === undefined ? { on } : { on, link: rpcFor(undefined) };
        }
        return linkedMachine(id) ?? (awayUnopened(id) ? "pending" : { on: undefined });
    };
    /** The machine whose panel is current (takes the session's actions); null while it's still opening. */
    const terminalOn = () => {
        const at = terminalAt();
        return at === "pending" ? null : at.on;
    };
    /** The machine whose panel shows: the current one, or the window's own while an account's sign-in shows (Settings). */
    const terminalShowing = () => {
        const login = terminalLogin();
        return login ? login.on : terminalOn();
    };
    // Opened while the session in view is still connecting: its machine's panel starts a shell once it's there.
    createEffect(on(terminalOpen, (open) => { if (open && untrack(terminalOn) === null) terminalOpenedEarly(); }, { defer: true }));
    // For that session only: going elsewhere first, it's over.
    createEffect(on(() => app.activeId, () => terminalOpenedEarly(false), { defer: true }));
    // None shows (another machine's session still opening): the sheet keeps no terminal row for it.
    createEffect(() => { if (terminalShowing() === null) setTerminalShown(false); });
    const [terminalMachines, setTerminalMachines] = createSignal<{ on: string | undefined; link: Rpc }[]>([{ on: undefined, link: rpc }]);
    const addTerminalMachine = (on: string, link: Rpc) => {
        if (!untrack(terminalMachines).some((m) => m.on === on)) setTerminalMachines((all) => [...all, { on, link }]);
    };
    createEffect(() => {
        const at = terminalAt();
        if (at !== "pending" && at.on !== undefined && at.link) addTerminalMachine(at.on, at.link);
    });
    // In a window on a server, a sign-in on the user's own computer (Settings → Providers): its panel, made if
    // there's none, opens it (TerminalPanel.tsx).
    if (machine) {
        terminalActions.loginOnHome = (ask) => {
            setHomeLogin(ask);
            void machineLink("").then((link) => addTerminalMachine("", link), reportError);
        };
        onCleanup(() => delete terminalActions.loginOnHome);
    }
    // Another session or Home in view: an account's sign-in tab no longer holds the window's own terminal there.
    createEffect(on(() => app.activeId, () => setTerminalLogin(false), { defer: true }));
    // Shells kept on other machines for this window's tabs (a reload): their panels come back now, not when one of
    // their sessions is next shown, so their shells are attached to again before they're let go (src/server/terminals.ts).
    onMount(() => {
        for (const on of tabMachines()) if (on !== (machine ?? "")) void machineLink(on).then((link) => addTerminalMachine(on, link), () => undefined);
    });
    // The chunks of what opens later (Settings, the diff reader, the GitHub page, the palette, the dialogs), fetched
    // once nothing more pressing is left to do after the window opened: there by the time each is first opened, so
    // it's drawn in the frame that shows it, not one later. One at a time, each when the window is idle and no reply
    // is streaming on screen: fetching and compiling a chunk takes frames, and the conversation glides on those while
    // a reply streams. The terminal's goes first whatever is streaming: opened cold from the keyboard, what's typed
    // next would go to the message box (TerminalPanel.tsx).
    onMount(() => {
        const left: (() => Promise<unknown>)[] = [() => preloadTerminal(), ...[CommandPalette, SettingsNav, SettingsPage, GitHubPage, ReviewPane, McpDialog, PlanDialogs, RewindDialog, ImageViewer, CommitDialog, ArchiveDialog, FolderPicker, RecentlyDeleted, ...(isElectron ? [QuitDialog] : [])].map((c) => () => c.preload()), () => preloadProjectMenu()];
        // The sessions on screen: both of a split, else the one shown (which trails the one picked while it opens).
        const streaming = () => (splitIds()?.map(handleFor) ?? [stage() ?? handleFor(app.activeId)]).some((h) => h?.view.state.busy);
        const idle = typeof requestIdleCallback === "function";
        let waiting = 0;
        let fetching = false;
        let first = true;
        let off = false;
        const next = () => {
            waiting = 0;
            // A reply began meanwhile: taken up again when it's done (the effect below). Not the first, the terminal's.
            if (off || (!first && untrack(streaming))) return;
            first = false;
            fetching = true;
            void left.shift()!().catch(() => undefined).then(() => ((fetching = false), soon()));
        };
        const soon = () => {
            if (off || waiting || fetching || !left.length || (!first && untrack(streaming))) return;
            waiting = idle ? requestIdleCallback(next, { timeout: 4000 }) : (setTimeout(next, first ? 2000 : 50) as unknown as number);
        };
        createEffect(() => (streaming(), soon()));
        onCleanup(() => {
            off = true;
            if (waiting) (idle ? cancelIdleCallback : clearTimeout)(waiting);
        });
    });
    // Put in the first time each opens, and kept (to close as it closes).
    const paletteShown = createMemo<boolean>((was) => was || paletteOpen(), false);
    const mcpShown = createMemo<boolean>((was) => was || Boolean(mcpOpen()), false);
    const planShown = createMemo<boolean>((was) => was || Boolean(planDialog()), false);
    const archiveShown = createMemo<boolean>((was) => was || Boolean(archiveRequest()), false);
    const commitShown = createMemo<boolean>((was) => was || Boolean(commitRequest()), false);
    const rewindShown = createMemo<boolean>((was) => was || rewindOpen(), false);
    const imageShown = createMemo<boolean>((was) => was || Boolean(viewedImage()), false);
    /** Whether a theme has been chosen since the window started: from then on the scene stays, empty while none is. */
    let themed = false;
    const sceneWanted = () => (themed ||= Boolean(prefs.themeId));
    const folderShown = createMemo<boolean>((was) => was || Boolean(folderPickerOpen()), false);
    const deletedShown = createMemo<boolean>((was) => was || deletedOpen(), false);
    const active = () => handleFor(app.activeId);
    const agent = () => {
        const id = agentFocus();
        return id ? active()?.view.agents.find((a) => a.id === id) : undefined;
    };
    /**
     * The session the stage shows: the one picked or, while one that isn't open here yet opens (until "Opening
     * session…" would show), the one it was picked from, held as it was and inert: the stage doesn't go empty, and
     * the panel close, for the moment the session takes to come. Not a sub-agent's view (that one goes back to its
     * session as another is picked).
     */
    const shown = createMemo<{ h: SessionHandle; plain: boolean } | undefined>((prev) => {
        const h = active();
        if (h) return prev?.h === h && prev.plain === !agent() ? prev : { h, plain: !agent() };
        const o = app.opening;
        const waiting = o !== undefined && o.id === app.activeId && !o.visible && !o.error;
        return waiting && prev?.plain && handleFor(prev.h.id) === prev.h ? prev : undefined;
    });
    const stage = () => shown()?.h;
    /** Another session is opening while the last one is held on the stage (shown). */
    const holding = () => !split() && Boolean(stage() && stage() !== active());
    /**
     * The opening screen: a session opening, with none held while it does (or past the moment one is). Not New session's.
     * Not once it's here and "Opening session…" never showed: that's only to be kept up its least time (state/app.ts),
     * and in between the stage would be let go of and made again (the session left with it, not kept: Panes.tsx).
     */
    const openingScreen = () => !split() && app.opening !== undefined && app.opening.id === app.activeId && !holding() && (app.opening.visible || !active());
    const blocked = () => Boolean(document.querySelector(".dialog-backdrop, .popover"));

    // Another session: its own view, not the last one's sub-agent or review. Between a split's two, each one's own
    // comes back (state/split.ts); anywhere else, the split ends.
    // (Not `defer`: a deferred first run doesn't keep the id it saw, and the first change would come from nowhere.)
    let seen = false;
    createEffect(
        on(
            () => app.activeId,
            (to, from) => {
                if (!seen) return void (seen = true);
                if (focusMoved(from, to)) return;
                setAgentFocus(undefined);
                setReview(undefined);
            },
        ),
    );
    // One of a split's two deleted, here or elsewhere: its pane closes.
    createEffect(() => prune());
    // After a reload, the split's other session opens too, once the lists say what's there.
    createEffect(on(() => app.sessionsLoaded, (loaded) => loaded && restoreSplit()));

    // Enter-sends decides what Enter and Mod+Enter are bound to.
    createEffect(() => setEnterSends(prefs.enterSends));

    // What Settings covers stays mounted (lib/cover.ts): focus in it (the composer, say) leaves as Settings opens,
    // so typing there doesn't edit, or Enter send, a prompt out of sight.
    createEffect(on(settingsTab, (tab) => {
        if (!tab) return;
        const focused = document.activeElement as HTMLElement | null;
        if (focused?.closest?.("[data-covered], .keep.covered")) focused.blur();
    }, { defer: true }));

    // The desktop app's question before it quits, in the window rather than the system's box (QuitDialog.tsx).
    const [quitAsk, setQuitAsk] = createSignal<QuitAsk>();
    onMount(() => {
        if (!isElectron) return;
        /** The question being put up (its code loading), until it's up or taken down. */
        let coming: number | undefined;
        const off = electron?.onQuitAsk?.((q) => {
            if ("end" in q) {
                if (coming === q.id) coming = undefined;
                return void (quitAsk()?.id === q.id && setQuitAsk(undefined));
            }
            // Asked: said at once, before loading or drawing anything, and nothing shown. The app tells it to show the
            // question only while nothing else asks it (desktop-electron/src/quit-ask.ts): one question up at a time.
            if (!q.show) return void electron?.quitReply?.(q.id, "asked");
            if (quitAsk()?.id === q.id || coming === q.id) return;
            coming = q.id;
            QuitDialog.preload().then(
                () => coming === q.id && (coming = undefined, setQuitAsk(q)),
                () => coming === q.id && (coming = undefined, electron?.quitReply?.(q.id, "unable")),
            );
        });
        if (off) onCleanup(off);
    });

    // The window moves from its top strip and its edges (lib/window-drag.ts).
    onMount(() => {
        if (isTauri) onCleanup(installWindowDrag({ invoke: windowCommand, mac: os === "macos" }));
    });

    // Global shortcuts.
    onMount(() => {
        // Bound keys (the keybindings file over the defaults); Esc's ways out stay on Esc.
        const run: Record<string, (e: KeyboardEvent) => boolean | void> = {
            "app:commandPalette": () => void setPaletteOpen(!paletteOpen()),
            "app:settings": () => void setSettingsTab(settingsTab() ? undefined : "general"),
            "app:newSession": () => void (uncover(), newSession(app.homeCwd)),
            "app:toggleSidebar": () => void toggleSidebar(),
            "app:togglePanel": () => void togglePanel(),
            // The pane opens where the title bar's Changes would: on the worktree the agent works in, if another. Over the
            // file viewer (in the same place), it shows the diffs.
            "app:toggleReview": () => (review() && !review()!.file ? void setReview(undefined) : active() ? void openReview() : false),
            // Not while Settings covers the session (it stays mounted under it): they'd act on it out of sight.
            "chat:modelPicker": () => void (!settingsTab() && setModelPickerOpen(true)),
            "chat:focusInput": () => void (!settingsTab() && requestComposerFocus()),
            // Find in the conversation in view (pages not drawn yet included), rather than the page's own find.
            // Nothing under Settings: the page's own find would match the conversation it covers (kept mounted).
            "app:find": () => (active() && !agent() && !settingsTab() ? void openFind() : false),
            "app:goToFile": () => openFinder("files"),
            "app:searchFiles": () => openFinder("search"),
            "app:previousSession": () => void cycleSession(-1),
            "app:nextSession": () => void cycleSession(1),
            "app:switchBranch": () => void (!settingsTab() && openGit("openBranches")),
            // The GitHub page, for the project of what's in front (it works out which: components/github/nav.ts).
            "app:pullRequests": () => void setGithubPage({ kind: "pr" }),
            "app:issues": () => void setGithubPage({ kind: "issue" }),
        };
        /** Those that work with a dialog open (nothing behind one changes otherwise: it may be about the session in view). */
        const overDialogs = new Set(["app:commandPalette", "app:settings"]);
        const onKey = (e: KeyboardEvent) => {
            const action = actionOf(e, ["Global"]);
            // Most keys are typing: nothing below looks at the page for them.
            if (!action && e.key !== "Escape") return;
            // ⌘F does nothing under Settings, a dialog open or not: the page's own find would match the
            // conversation it covers (kept mounted under it).
            if (action === "app:find" && settingsTab()) return e.preventDefault();
            const dialog = () => document.querySelector(".dialog-backdrop");
            if (action === "app:toggleTerminal") {
                if (!dialog()) e.preventDefault(), setTerminalOpen(!terminalOpen());
                return;
            }
            // The terminal keeps its keys.
            if ((e.target as HTMLElement)?.closest?.(".terminal-emulator")) return;
            if (action && run[action] && !e.defaultPrevented && (overDialogs.has(action) || !dialog())) {
                if (run[action]!(e) !== false) e.preventDefault();
                return;
            }
            if (e.defaultPrevented || blocked()) return;
            const typing = (document.activeElement as HTMLElement | null)?.matches?.("input, textarea, select, [contenteditable]");
            if (e.key === "Escape" && !e.ctrlKey && !e.metaKey && !e.altKey) {
                // Esc closes the rail's drawer first.
                if (railOpen()) return e.preventDefault(), setRailOpen(false);
                // Esc leaves Settings, a sub-agent's view and the review.
                if (settingsTab()) return typing ? undefined : (e.preventDefault(), setSettingsTab(undefined));
                // A sub-agent's own goes back to the one it's under.
                if (agent()) return typing ? undefined : (e.preventDefault(), setAgentFocus(agent()!.parentId));
                // Full screen first, then the reader.
                if (panelFull() && shellLayout().inspector.open) return e.preventDefault(), setPanelFull(false);
                if (review()) return e.preventDefault(), closeReview();
            }
            // And otherwise interrupts a working session.
            // Not while it asks something, its own or what this computer asks for it (a session on a server: lib/lent.ts):
            // Esc is the card's then.
            // Nor from the side chat: its Esc is its own (Composer).
            if (action === "app:interrupt" && !asideFocused() && canStop(active()?.view.state) && !active()?.view.state.interactions.length && !(app.activeId && far.asks?.(app.activeId))) {
                e.preventDefault();
                interrupt();
            }
        };
        // The rail's drawer is over the session: Esc closes it, and a request card behind it
        // (which listens first, in the capture phase) doesn't take Esc or its number keys meanwhile.
        // Registered before any card's, so it runs first.
        const drawerKeys = (e: KeyboardEvent) => {
            if (!railOpen() || e.metaKey || e.ctrlKey || e.altKey || blocked()) return;
            if ((e.target as HTMLElement | null)?.matches?.("input, textarea, select, [contenteditable]")) return;
            if (e.key === "Escape") {
                e.preventDefault();
                setRailOpen(false);
            } else if (!/^[0-9]$/.test(e.key)) return;
            e.stopImmediatePropagation();
        };
        window.addEventListener("keydown", drawerKeys, true);
        window.addEventListener("keydown", onKey);
        onCleanup(() => {
            window.removeEventListener("keydown", drawerKeys, true);
            window.removeEventListener("keydown", onKey);
        });
        // Highlighting and markdown are ready by the time the first reply arrives.
        setTimeout(warmUp, 1500);
        setTimeout(warmMarkdown, 1500);
    });

    // "(2) Cavvy" while sessions wait for you.
    createEffect(() => {
        const n = attentionCount();
        const title = active()?.view.state.title;
        document.title = `${n ? `(${n}) ` : ""}${title ? `${title} · ` : ""}Cavvy`;
    });

    // The inspector column shows the diff reader while a review is open, else the session's panel.
    const reviewing = () => Boolean(review() && active() && !covered());
    // Its column stays while a session opens (empty until it comes), rather than closing and opening again.
    // In a split it shows the focused session's views, a sub-agent's view in its pane or not.
    // In a split, the other session's diff reader holds it open and as wide (state/split.ts besideReads).
    const heldOpen = () => Boolean(split() && besideReads() && !covered());
    const panelShown = () => Boolean((prefs.panel || heldOpen()) && (split() || (openingScreen() ? !app.opening?.error : stage())) && (split() || !agent()) && !covered());
    const layout = () => shellLayout();
    const drawerOpen = () => layout().railMode === "overlay" && railOpen();
    // The drawer takes focus as it opens, so nothing behind it keeps it.
    createEffect(on(drawerOpen, (open) => {
        if (open) queueMicrotask(() => document.querySelector<HTMLElement>(".win-rail button:not([disabled])")?.focus());
    }, { defer: true }));
    const inspOpen = () => reviewing() || panelShown();
    // Under Settings the inspector's column closes, but what was in it stays mounted (covered), as the session does.
    const reviewKept = () => Boolean(review() && active());
    // Closing, the panel keeps what's in it until it has slid away: emptied at once, a blank panel slid shut.
    // `panelGone`: it's closed and has finished closing (so it's still false at the moment it's told to close).
    const [panelGone, setPanelGone] = createSignal(!prefs.panel);
    // Wanted open: by you, or (in a split) by the other session's diff reader.
    const panelWanted = () => prefs.panel || heldOpen();
    createEffect(on(panelWanted, (open) => {
        if (open) return void setPanelGone(false);
        // Its move has begun once this update is in the DOM: its column closing (docked), or the panel itself (floating).
        queueMicrotask(() => {
            void Promise.allSettled(moving([".sheet", ".insp"], (p) => INSPECTOR_MOVES.includes(p)).map((a) => a.finished)).then(() => { if (!panelWanted()) setPanelGone(true); });
        });
    }, { defer: true }));
    const panelKept = () => Boolean((prefs.panel || !panelGone()) && panelFor() && (split() || !agent()) && !openingScreen());
    /** The session the panel is for: the focused one in a split (empty while it opens), else the one on the stage. */
    const panelFor = () => (split() ? active() : stage());
    // The sizes go on the elements that use them, not on .app: a custom property changing on an
    // element restyles everything under it, so on .app each frame of a drag restyled the window.
    // shell.css registers them as not inherited, and nothing takes one with `inherit` (WebKit keeps a
    // stale value there): each element that reads a size has it set here, on itself.
    const railWidth = () => railDrag() ?? prefs.sidebarWidth;
    // The steps of the column's size that its contents' styles read (shell.css .main); none until it's measured.
    // In a split each pane has its own (components/Panes.tsx).
    const narrow = createMemo(() => (layout().sheet.w && !split() ? columnSteps(layout().column.w, COLUMN_NARROW) : undefined));
    const short = createMemo(() => (layout().sheet.h ? columnSteps(layout().column.h, COLUMN_SHORT) : undefined));

    return (
        <div
            class={`app ${isDesktop ? `tauri os-${os}${isElectron ? " electron" : ""}` : "browser"} ${prefs.sidebar ? "" : "rail-off"}`}
            data-machine={machine}
            data-rail={layout().railMode === "overlay" ? "overlay" : "docked"}
            data-railopen={layout().railMode === "overlay" && layout().railShown ? "on" : "off"}
            data-insp={inspOpen() ? "on" : "off"}
            data-inspmode={layout().inspector.mode}
            data-inspshort={layout().inspector.short ? "on" : "off"}
            data-inspfull={layout().inspector.full ? "on" : "off"}
            // Full screen with no sidebar beside it: the panel's top row starts with the sidebar's buttons (shell.css).
            data-lead={layout().inspector.full && (!prefs.sidebar || layout().railMode === "overlay") ? "" : undefined}
            data-inspdocking={inspectorDocking() ? "on" : undefined}
            data-sliding={tracksSliding() ? "on" : undefined}
            data-term={layout().terminal.shown ? "on" : "off"}
            data-tmax={layout().terminal.maximized ? "on" : "off"}
            data-settings={settingsTab() ? "on" : "off"}
        >
            {/* A theme's scene, behind everything: loaded only once a theme is chosen, and kept so the last one fades out when it's turned off. */}
            {sceneWanted() && <ThemeBackdrop />}
            <Show when={app.conn === "open" || app.hello} fallback={<Disconnected />}>
                <div class="win" style={{ "--rail-w": `${railWidth()}px` }}>
                    {/* The window's edges move it, under the rail and the sheet (and so does its whole top strip: lib/window-drag.ts). */}
                    <div class="win-drag" data-window-drag />
                    <div class="rail-scrim" aria-hidden="true" onClick={() => setRailOpen(false)} />
                    {/* The rail sits straight on the window glass; in narrow windows it's a drawer over the sheet. */}
                    <div class="win-rail" inert={!layout().railShown} style={{ "--rail-w": `${railWidth()}px` }}>
                        <Show when={prefs.sidebar || layout().railMode === "overlay"}>
                            <div class="settings-host">
                                <Show when={settingsTab()}>
                                    <SettingsNav />
                                </Show>
                            </div>
                            {/* Kept under Settings, hidden, so coming back doesn't build the rail again. */}
                            <div class="keep" classList={{ covered: !!settingsTab() }}>
                                <Sidebar />
                            </div>
                        </Show>
                    </div>
                    {/* One opaque sheet: the conversation | the inspector, and the terminal under both. */}
                    {/* Behind the open drawer the sheet takes no focus, clicks or keys (Enter on a focused Allow, say). */}
                    <div
                        class="sheet"
                        inert={drawerOpen()}
                        style={{
                            "--insp-col": inspOpen() && layout().inspector.mode === "dock" ? `${layout().inspector.width}px` : "0px",
                            "--term-h": `${layout().terminal.height}px`,
                        }}
                    >
                        <main class="main" data-narrow={narrow()} data-short={short()}>
                            <Reconnecting />
                            {/* In a box of its own: adding or removing it beside the session would restyle all of it. */}
                            <div class="settings-host">
                                <Show when={settingsTab()}>
                                    <RenderBoundary>
                                        <SettingsPage />
                                    </RenderBoundary>
                                    <ErrorCards place="settings" />
                                </Show>
                            </div>
                            {/* The GitHub page, over the session as Settings is. Its keys, and leaving it for another session,
                                are its own (components/github/GitHubPage.tsx): nothing of it is here but its place. */}
                            <div class="settings-host github-host">
                                <Show when={githubPage()}>
                                    <RenderBoundary>
                                        <GitHubPage rail={() => <RailButtons />} />
                                    </RenderBoundary>
                                </Show>
                            </div>
                            {/* What the settings page covers stays mounted and laid out under it: coming back shows it
                                as it was (scrolled where it was, nothing to build, lay out or fetch again). See lib/cover.ts. */}
                            <div class="keep" data-covered={covered() ? "" : undefined} aria-hidden={covered() ? "true" : undefined} inert={holding() || undefined} onFocusIn={skipCovered}>
                                <RenderBoundary resetKey={() => `${app.activeId}:${agentFocus()}`}>
                                    <Switch
                                        fallback={
                                            <>
                                                <Header />
                                                <Home />
                                            </>
                                        }
                                    >
                                        <Match when={!split() && openingScreen() && app.opening}>
                                            {(opening) => <>
                                                <Header title={(app.sessions.find((s) => s.id === opening().id) ?? app.archived.find((s) => s.id === opening().id))?.title} />
                                                <div class="session-opening" aria-busy={!opening().error}>
                                                    <Show when={opening().error} fallback={<Show when={opening().visible}><div role="status"><Spinner size={16} /> Opening session…</div><div class="session-skeleton" aria-hidden="true"><i /><i /><i /></div></Show>}>
                                                        <p role="alert" class="selectable">Couldn't open this session: {opening().error}</p>
                                                        <button class="ghost-btn" disabled={app.conn !== "open"} onClick={() => void activate(opening().id)}>Retry opening session</button>
                                                    </Show>
                                                </div>
                                            </>}
                                        </Match>
                                        <Match when={!split() && active() && agent()}>
                                            <AgentView handle={active()!} agent={agent()!} />
                                        </Match>
                                        {/* Not keyed: a second session coming or going leaves the first one's pane as it was. */}
                                        <Match when={split() || stage()}>
                                            <Panes single={stage()} />
                                        </Match>
                                        <Match when={app.activeId}>
                                            <Header />
                                            <div class="home-wait">
                                                <p class="muted" role="status">Waiting to reopen your session…</p>
                                                <button class="ghost-btn" disabled={app.conn !== "open"} onClick={() => void restoreActiveSession()}>Retry opening session</button>
                                            </div>
                                        </Match>
                                    </Switch>
                                </RenderBoundary>
                            </div>
                        </main>
                        <div class="insp" data-covered={covered() ? "" : undefined} aria-hidden={covered() ? "true" : undefined} inert={holding() || undefined} onFocusIn={skipCovered} style={{ "--insp-w": `${layout().inspector.width}px`, "--insp-bottom": `${layout().inspector.bottom}px` }}>
                            <Show when={panelShown() && !reviewing() && !heldOpen() && layout().inspector.mode === "dock"}>
                                <InspectorResizer />
                            </Show>
                            {/* Full screen covers the title bar: with the sidebar hidden, its two buttons stay here (shell.css). */}
                            <Show when={panelFull()}>
                                <div class="insp-lead">
                                    <RailButtons />
                                </div>
                            </Show>
                            <Show
                                when={reviewKept()}
                                fallback={
                                    <Show when={panelKept() && panelFor()} keyed>
                                        {(h) => <RenderBoundary resetKey={() => app.activeId}><RightPanel handle={h} /></RenderBoundary>}
                                    </Show>
                                }
                            >
                                {/* The reader with the panel's rail beside it: it's one of the panel's views. */}
                                <RenderBoundary resetKey={() => app.activeId}>
                                    <div class="insp-rv">
                                        <ReviewPane handle={active()!} />
                                        <ReviewRail handle={active()!} />
                                    </div>
                                </RenderBoundary>
                            </Show>
                        </div>
                        <For each={terminalMachines()}>{(m) => (
                            <RenderBoundary><TerminalPanel on={m.on} link={m.link} current={terminalOn() === m.on} showing={terminalShowing() === m.on} cwd={terminalOn() === m.on ? (active()?.view.state.cwd ?? app.homeCwd) : undefined} hidden={covered()} /></RenderBoundary>
                        )}</For>
                    </div>
                </div>
                <LayoutKeeper panel={panelShown()} review={reviewing() || heldOpen()} />
            </Show>
            <Show when={paletteShown()}><CommandPalette files={openFinder} remove={deleteOpen} /></Show>
            <Show when={rewindShown()}><RewindDialog /></Show>
            <Show when={mcpShown()}><McpDialog /></Show>
            <Show when={folderShown()}><FolderPicker /></Show>
            <TrustDialog />
            <Show when={planShown()}><PlanDialogs /></Show>
            <Show when={archiveShown()}><ArchiveDialog /></Show>
            <Show when={deletedShown()}><RecentlyDeleted /></Show>
            <RunSheet />
            <Show when={commitShown()}><CommitDialog /></Show>
            <Show when={gitDialog()}><GitDialogs /></Show>
            <Show when={imageShown()}><ImageViewer /></Show>
            <Show when={quitAsk()} keyed>
                {(q) => <QuitDialog ask={q} onDone={() => quitAsk() === q && setQuitAsk(undefined)} />}
            </Show>
            <Show when={isElectron && HostLayer()} keyed>
                {(Layer) => <Layer />}
            </Show>
            {/* Errors' last resort: shows only when none of the places above is on screen (ErrorCards.tsx). */}
            <ErrorCards place="window" />
        </div>
    );
}
