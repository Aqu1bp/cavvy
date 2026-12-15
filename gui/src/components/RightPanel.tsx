import { batch, createEffect, createMemo, createResource, createSignal, For, lazy, Match, on, onCleanup, onMount, Show, Switch } from "solid-js";
import { GalleryVerticalEnd, Check, FileDiff, FileText, Folder, Globe, MessageSquareText, PanelRight, Plus, Smartphone, SquareTerminal, X } from "lucide-solid";
import type { ChangesInfo, GitFileDiff } from "@shared/protocol";
import type { SessionHandle } from "../state/app";
import { app, awayMachine, connOn, homeOn, reportError, rpc, rpcFor } from "../state/app";
import { setPrefs } from "../state/prefs";
import { closeReview, inspectorPane, review, setInspectorPane, setReview } from "../state/ui";
import { collapsePanel } from "../state/actions";
import { withShortcut } from "../state/keybindings";
import { changedOutside, defaultView, sessionReadReady, useGitChanges } from "../state/changes";
import { whereWorks, workView } from "../lib/working-in";
import { agentRows, backgroundOf, commandRows, rowLive, type WorkRow } from "../lib/background";
import { nameOf, neighborTab, tabName, type Change, type InspectorPane } from "../lib/inspector";
import { Menu } from "./ui/Menu";
import { uncleared } from "../lib/background-cleared";
import { Transcript } from "./Transcript";
import { Composer } from "./Composer";
import { browserUnseen, loadBrowserState } from "../state/browser";
import { loadSimulatorState, simulatorOffered, simulatorState, simulatorUnseen } from "../state/simulator";

const PanelActions = lazy(() => import("./PanelActions"));
const PanelPicker = lazy(() => import("./PanelPicker"));
const ProjectChanges = lazy(() => import("./ProjectChanges"));

/** `pathToken`: the name hides a registered value (GitFileDiff.pathToken): the reader opens it by that. */
type Listed = { path: string; change: Change; added: number; removed: number; kind?: GitFileDiff["kind"]; from?: string; pathToken?: string };

/**
 * What changed in the folder, as the diff reader shows it when no view is picked: This session's changes once a turn
 * has finished, else Git's uncommitted changes, whoever made them; or Cavvy's own record of its edits outside a
 * repository. Where the session works in another worktree (whereWorks), what it changed there, as the header counts.
 */
function useFolderChanges(handle: () => SessionHandle) {
    const away = () => whereWorks(handle().view.state)?.path;
    const [git] = useGitChanges(handle, () => (away() ? workView(handle().view.state) : handle().view.state.ownBranch ? "branch" : defaultView(handle().id)), () => undefined, () => undefined, away, undefined, { summary: true });
    // Only asked for outside a repository, where git has nothing to say. On a yes or no, not on
    // git's reply itself: each new reply would otherwise ask again for the same change.
    const notRepo = createMemo(() => git()?.repo === false);
    const [edits] = createResource(
        () => notRepo() && sessionReadReady(handle()) && { id: handle().id, n: handle().view.state.filesChanged, edits: handle().view.state.edits, busy: handle().view.state.busy },
        ({ id }) =>
            rpc.call("session.changes", { id }).catch((e): ChangesInfo & { error?: string } => {
                if (sessionReadReady(handle())) reportError(e);
                // Said, not left loading: the pane shows why, and still opens the reader.
                return { files: [], added: 0, removed: 0, tracked: true, error: e instanceof Error ? e.message : String(e) };
            }),
    );
    return createMemo(() => {
        const g = git();
        // Not the answer for where the session was before (kept while the new one's asked for).
        if (!g || g.worktree !== away()) return undefined;
        if (g.repo) {
            const files: Listed[] = g.files.map((f) => ({ path: f.path, change: f.change, added: f.added, removed: f.removed, kind: f.kind, from: f.from, ...(f.pathToken ? { pathToken: f.pathToken } : {}) }));
            return { repo: true, files, count: g.files.length + g.more, more: g.more, atLeast: Boolean(g.moreAtLeast), added: g.added, removed: g.removed, error: g.error };
        }
        const e = edits();
        if (!e) return undefined;
        const files: Listed[] = e.files.map((f) => ({ path: f.path, change: f.status, added: f.added, removed: f.removed }));
        return { repo: false, files, count: files.length, more: 0, atLeast: false, added: e.added, removed: e.removed, error: (e as { error?: string }).error, untracked: e.tracked === false };
    });
}

/** Each view's name, at the head of its pane. */
const TITLES: Record<InspectorPane, string> = { changes: "Changes", tasks: "Background tasks", terminal: "Terminal", sidechat: "Side chat", browser: "Browser", simulator: "Simulator" };

const TasksPane = lazy(() => import("./TasksPane"));

/** The side chat (SideChatPane), loaded when it's first shown. */
const SideChatPane = lazy(() => import("./SideChatPane"));

/** The Browser pane is loaded when it's first shown, with its menu and bars (BrowserTools.tsx). */
const BrowserPane = lazy(() => import("./BrowserPane").then((m) => ({ default: m.BrowserPane })));
/** The Simulator pane is loaded when it's first shown: only a Mac with Xcode, or a server lent one's, ever shows it. */
const SimulatorPane = lazy(() => import("./SimulatorPane").then((m) => ({ default: m.SimulatorPane })));

/** What the panel's views hold, for its tabs and its panes: the folder's changes, the agents and the commands. */
function usePanelWork(handle: () => SessionHandle) {
    const changes = useFolderChanges(handle);
    const tasks = createMemo(() => backgroundOf(handle().view.state));
    const agents = createMemo(() => uncleared(handle().id, agentRows(tasks(), handle().view.agents)));
    const commands = createMemo(() => uncleared(handle().id, commandRows(tasks())));
    // What the agent does in the browser and simulator is told even while the pane isn't showing (a dot on its icon).
    // Another machine's session: what this computer lends it is loaded first (lib/lent.ts).
    createEffect(on([() => handle().id, () => handle().ready()], ([id, ready]) => void (ready && (awayMachine(id) === undefined ? Promise.resolve() : import("../lib/lent")).then(() => (void loadBrowserState(id).catch(() => undefined), void loadSimulatorState(id).catch(() => undefined))))));
    return { changes, agents, commands };
}

// Like the selected pane, the tab order belongs to the window. Keep it across panel
// remounts (including the diff reader), never retaining session handles or pane contents.
const [openTabs, setOpenTabs] = createSignal<InspectorPane[]>([]);
const tools = Object.keys(TITLES) as InspectorPane[];
const icons = { changes: FileDiff, tasks: GalleryVerticalEnd, terminal: SquareTerminal, sidechat: MessageSquareText, browser: Globe, simulator: Smartphone };

/** What the tabs count: a session's work, or (before one) the chosen folder's changes alone. */
type PanelWork = Pick<ReturnType<typeof usePanelWork>, "agents" | "commands"> & { changes: () => { count: number; atLeast: boolean; added: number; removed: number } | undefined };

function PanelTabs(p: { handle?: SessionHandle; work?: PanelWork; reviewing?: boolean }) {
    const running = (rows: readonly WorkRow[]) => rows.filter(rowLive).length;
    const file = () => p.reviewing && review()?.file;
    const current = () => p.reviewing ? "changes" : p.handle ? inspectorPane() : projectPane();
    const picking = () => !file() && current() === "picker";
    const offered = (id: InspectorPane) => p.handle
        ? id !== "simulator" || simulatorOffered(p.handle.id) || current() === id
        : id !== "simulator" && id !== "sidechat";
    const tabs = createMemo(() => openTabs().filter(offered));
    const [menu, setMenu] = createSignal(false);
    let add: HTMLButtonElement | undefined;
    let strip!: HTMLDivElement;
    const reveal = () => strip.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
    onMount(() => {
        const observer = new ResizeObserver(reveal);
        observer.observe(strip);
        onCleanup(() => observer.disconnect());
    });
    createEffect(on([tabs, current, file], () => queueMicrotask(reveal)));

    // Also catch panes opened from a shortcut, a notification or the conversation.
    createEffect(() => {
        if (file()) return;
        const id = current();
        if (id === "picker") return;
        setOpenTabs((old) => old.includes(id) ? old : [...old, id]);
    });

    const show = (id: InspectorPane) => batch(() => {
        setMenu(false);
        if (id === current() && !file()) return;
        // Resume the session's view. Only explicit links from chat request a new file or scope.
        if (id === "changes" && p.handle) return void setReview({});
        setReview(undefined);
        setInspectorPane(id);
        setPrefs("panel", true);
    });
    const openFiles = () => void import("./ReviewPane").then((m) => m.openFinder("files")).catch(reportError);
    const focusTab = () => queueMicrotask(() => document.querySelector<HTMLButtonElement>('.panel-tabs [aria-selected="true"]')?.focus());
    function close(id: InspectorPane) {
        const next = neighborTab(tabs(), id);
        batch(() => {
            const selected = !file() && current() === id;
            setOpenTabs((old) => old.filter((t) => t !== id));
            // Esc in the reader must not bring a closed tab back.
            if ((p.reviewing || (p.handle && next === "changes")) && id === inspectorPane()) {
                setInspectorPane("picker");
            }
            if (!selected) {
                if (file() && id === "changes") setReview((r) => r && { ...r, back: undefined });
                return;
            }
            if (next) show(next);
            else {
                collapsePanel();
            }
        });
        focusTab();
    }
    function navigate(e: KeyboardEvent, id?: InspectorPane) {
        const list = tabs();
        const index = id ? list.indexOf(id) : list.length;
        if (e.key === "Delete") return e.preventDefault(), id ? close(id) : closeReview();
        if (!list.length) return;
        if (e.key === "Home") show(list[0]!);
        else if (e.key === "End") show(list[list.length - 1]!);
        else if (e.key === "ArrowRight") show(list[index + 1] ?? list[0]!);
        else if (e.key === "ArrowLeft") show(list[index - 1] ?? list[list.length - 1]!);
        else return;
        e.preventDefault();
        focusTab();
    }

    const count = (id: InspectorPane) => {
        if (id === "changes") {
            const c = p.work?.changes();
            return c?.count ? c.count.toLocaleString() + (c.atLeast ? "+" : "") : undefined;
        }
        return id === "tasks" && p.work ? (running(p.work.agents()) + running(p.work.commands())) || undefined : undefined;
    };
    const mark = (id: InspectorPane) => {
        if (!p.handle || !p.work) return;
        if (id === "tasks" && p.work.agents().some((r) => r.status === "waiting")) return { tone: "amber", text: "A sub-agent needs you" };
        if (id === "browser" && browserUnseen(p.handle.id)) return { tone: "accent", text: "The agent opened a page" };
        if (id === "simulator" && simulatorUnseen(p.handle.id)) return { tone: "accent", text: "The agent used the simulator" };
        if (id === "sidechat") {
            switch (p.handle.view.state.sideChat?.status) {
                case "running": return { tone: "accent", text: "Working" };
                case "waiting": return { tone: "amber", text: "Needs you" };
                case "error": return { tone: "red", text: "Stopped with an error" };
            }
        }
    };
    const name = (id: InspectorPane) => {
        const n = count(id);
        const c = id === "changes" && p.work?.changes();
        if (n && c) return tabName(TITLES[id], `${n} ${c.count === 1 ? "file" : "files"}, +${c.added.toLocaleString()} −${c.removed.toLocaleString()}`);
        return tabName(TITLES[id], n ? `${n} running` : undefined, mark(id)?.text);
    };
    // What the tabs not in the strip would say: a request first, then work under way.
    const behind = () => {
        const hidden = tools.filter((id) => offered(id) && !tabs().includes(id));
        const asks = hidden.map(mark).find((m) => m && m.tone !== "accent");
        if (asks) return asks;
        const id = hidden.find((id) => mark(id) || (id === "tasks" && count(id)));
        return id && { tone: "accent", text: name(id) };
    };
    function Label(l: { id: InspectorPane }) {
        const Icon = icons[l.id];
        return <>
            <span class="panel-tab-icon">
                <Icon size={15} />
                <Show when={mark(l.id)}>{(m) => <span class="rail-dot" data-tone={m().tone} title={m().text} />}</Show>
            </span>
            <span class="menu-item-name">{TITLES[l.id]}</span>
            <Show when={count(l.id)}>{(n) => <span class="panel-count">{n()}</span>}</Show>
        </>;
    }
    return (
        <>
            <header class="inspector-head">
                <div ref={strip} class="panel-tabs" role="tablist" aria-label="Side panel">
                    <For each={tabs()}>{(id) => {
                        const selected = () => !file() && current() === id;
                        return (
                            <div class="panel-tab" data-pane={id} classList={{ selected: selected() }}>
                                <button type="button" role="tab" aria-selected={selected()} tabIndex={selected() ? 0 : -1}
                                    aria-label={name(id)} data-tip={name(id)} onKeyDown={(e) => navigate(e, id)}
                                    onClick={() => show(id)} onAuxClick={(e) => e.button === 1 && close(id)}>
                                    <Label id={id} />
                                </button>
                                <button class="tab-close" type="button" aria-label={`Close ${TITLES[id]} tab`} onClick={() => close(id)}><X size={13} /></button>
                            </div>
                        );
                    }}</For>
                    <Show when={file()}>{(f) => (
                        <div class="panel-tab selected">
                            <button role="tab" aria-selected="true" onKeyDown={(e) => navigate(e)} data-tip={f().path}><FileText size={15} /><span class="menu-item-name">{nameOf(f().path)}</span></button>
                            <button class="tab-close" aria-label="Close file tab" onClick={closeReview}><X size={13} /></button>
                        </div>
                    )}</Show>
                </div>
                <button ref={add} class="rail-tab" aria-label="Add tab" data-tip="Add tab" aria-haspopup="menu" aria-expanded={menu()} data-state={menu() ? "open" : undefined} onClick={() => setMenu(!menu())}>
                    <Plus size={19} />
                    <Show when={behind()}>{(m) => <span class="rail-dot" data-tone={m().tone} title={m().text} />}</Show>
                </button>
                <Menu label="Add tab" open={menu()} anchor={() => add} onClose={() => setMenu(false)} placement="bottom" align="start" width={244}>
                    <button class="menu-item" role="menuitem" onClick={() => { setMenu(false); openFiles(); }}>
                        <Folder size={15} /><span class="menu-item-name">Files</span>
                    </button>
                    <For each={tools.filter(offered)}>{(id) => (
                        <button class="menu-item" role="menuitem" aria-label={name(id)} title={name(id)} onClick={() => show(id)}>
                            <Label id={id} />
                            <Show when={tabs().includes(id)}><Check size={14} /></Show>
                        </button>
                    )}</For>
                </Menu>
                <span class="grow" />
                <Show when={!picking()}>
                    <PanelActions handle={p.handle} />
                </Show>
                <button class="rail-tab" type="button" aria-label="Collapse side panel" data-tip={withShortcut("Collapse side panel", "app:togglePanel")} onClick={collapsePanel}>
                    <PanelRight size={16} />
                </button>
            </header>
            <Show when={picking()}>
                {/* The keyboard follows the pick to its tab; the terminal takes it itself. */}
                <PanelPicker show={(id) => (show(id), id !== "terminal" && focusTab())} files={openFiles} />
            </Show>
        </>
    );
}

function projectPane() {
    const id = inspectorPane();
    return id === "sidechat" || id === "simulator" ? "picker" : id;
}

/**
 * The chosen folder's uncommitted files, before a session is there to ask (git.changes): read while Changes is one of
 * the tabs, and again as the folder may have changed (changedOutside).
 */
function useProjectChanges() {
    const [git, { refetch }] = createResource(
        () => {
            const cwd = app.homeCwd;
            const on = homeOn();
            return !!cwd && !app.activeId && openTabs().includes("changes") && connOn(on) === "open" && { cwd, on, link: rpcFor(undefined), outside: changedOutside() };
        },
        ({ cwd, on, link }) =>
            link.call("git.changes", { cwd }).then(
                (g) => ({ cwd, on, repo: g.repo, files: g.files.map((f) => ({ path: f.path, change: f.change, added: f.added, removed: f.removed, from: f.from })), count: g.files.length + g.more, more: g.more, atLeast: Boolean(g.moreAtLeast), added: g.added, removed: g.removed, error: undefined as string | undefined }),
                (e) => ({ cwd, on, repo: true, files: [], count: 0, more: 0, atLeast: false, added: 0, removed: 0, error: e instanceof Error ? e.message : String(e) }),
            ),
    );
    // Not another folder's answer, kept while this one's is asked for.
    const changes = createMemo(() => {
        const g = git();
        return g && g.cwd === app.homeCwd && g.on === homeOn() ? g : undefined;
    });
    return { changes, refetch };
}

/** The selected folder is available before the first message creates a session. */
export function ProjectPanel() {
    const { changes, refetch } = useProjectChanges();
    // Read again when its tab is chosen: a server's terminal changing the folder isn't heard of here (changedOutside).
    createEffect(on(() => projectPane() === "changes", (shown) => shown && void refetch(), { defer: true }));
    const work: PanelWork = { changes, agents: () => [], commands: () => [] };
    return (
        <aside class="panel" aria-label="Project tools">
            <PanelTabs work={work} />
            <Switch>
                <Match when={projectPane() === "changes"}>
                    <ProjectChanges changes={changes()} retry={() => void refetch()} />
                </Match>
                <Match when={projectPane() === "tasks"}>
                    <div class="blank" role="tabpanel" aria-label="Background tasks">
                        <GalleryVerticalEnd size={22} /><p class="blank-title">No background tasks</p>
                    </div>
                </Match>
                <Match when={projectPane() === "browser"}>
                    <div class="inspector-body insp-body br-body" role="tabpanel" aria-label="Browser">
                        <div class="pane"><BrowserPane /></div>
                    </div>
                </Match>
            </Switch>
        </aside>
    );
}

export function ReviewTabs(p: { handle: SessionHandle }) {
    // Made once: a call written in the prop would run again each time the tabs read it, and ask the server each time.
    const work = usePanelWork(() => p.handle);
    return <PanelTabs handle={p.handle} work={work} reviewing />;
}

export function RightPanel(p: { handle: SessionHandle }) {
    const work = usePanelWork(() => p.handle);
    const { agents, commands } = work;
    const title = () => {
        const id = inspectorPane();
        return id !== "picker" && TITLES[id];
    };
    createEffect(() => {
        if (inspectorPane() === "simulator" && simulatorState(p.handle.id)?.status === "unavailable") setInspectorPane("picker");
    });
    return (
        <aside class="panel" aria-label="Session details">
            {/* The folder's changes (the Changes icon's count) are the one thing here fetched once the session is open:
                until they're in, a window that just switched machines keeps its picture over the panel
                (desktop-electron/src/preload.ts). */}
            <Show when={work.changes() === undefined}>
                <div class="insp-loading" aria-busy="true" hidden />
            </Show>
            <PanelTabs handle={p.handle} work={work} />
            <Show when={title() && inspectorPane() !== "terminal"}>
                <div class="inspector-body insp-body" classList={{ "br-body": inspectorPane() === "browser" || inspectorPane() === "simulator" || inspectorPane() === "sidechat" }} role="tabpanel" aria-label={title() || undefined}>
                    {/* A pane is made when its tab is chosen: not when what's in it changes. */}
                    <Switch>
                        <Match when={inspectorPane() === "tasks"}>
                            <TasksPane handle={p.handle} agents={agents()} commands={commands()} />
                        </Match>
                        <Match when={inspectorPane() === "browser"}>
                            <div class="pane">
                                <BrowserPane handle={p.handle} />
                            </div>
                        </Match>
                        <Match when={inspectorPane() === "sidechat"}>
                            <SideChatPane handle={p.handle} views={{ Transcript, Composer }} />
                        </Match>
                        <Match when={inspectorPane() === "simulator"}>
                            <div class="pane">
                                <SimulatorPane handle={p.handle} />
                            </div>
                        </Match>
                    </Switch>
                </div>
            </Show>
        </aside>
    );
}
