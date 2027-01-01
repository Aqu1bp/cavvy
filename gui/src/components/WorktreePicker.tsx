import { createMemo, createResource, createSignal, lazy, Show, Suspense } from "solid-js";
import { ChevronDown, FolderGit2, GitBranch } from "lucide-solid";
import type { GitBranchList, WorktreeInfo } from "@shared/protocol";
import { app, homeInspected, homeKey, homeMaking, homeOn, homeOwnOffered, homeOwnWorktree, rpcFor, pickStart, setHomeDirect, startPicked } from "../state/app";
import { openProject } from "../state/actions";
import { openGit, requestComposerFocus } from "../state/ui";
import { basename } from "../lib/format";
import { machine } from "../lib/platform";
import { branchName } from "../lib/home-project";
import type { UsualStart } from "../lib/start-rows";
import type { NewWorktreeRequest, RemoveWorktreeRequest } from "./WorktreeDialogs";

/** Not in the startup bundle: fetched as the picker opens, before either is asked for. */
const dialogs = () => import("./WorktreeDialogs");
const NewWorktreeDialog = lazy(() => dialogs().then((m) => ({ default: m.NewWorktreeDialog })));
const RemoveWorktreeDialog = lazy(() => dialogs().then((m) => ({ default: m.RemoveWorktreeDialog })));

/** Home's menus: fetched as the pointer or the keyboard reaches what opens one (Home.tsx's project too). */
export const homeMenus = () => import("./HomeMenus");
const WorktreeMenu = lazy(() => homeMenus().then((m) => ({ default: m.WorktreeMenu })));
const StartMenu = lazy(() => homeMenus().then((m) => ({ default: m.StartMenu })));

/** Branches listed this lately (ms) aren't listed again: the pointer reaches the control just before it's pressed. */
const JUST_LISTED = 1000;

/**
 * Home's branch control, in its card: by default (where its server offers it) the new chat gets a worktree of its own,
 * made as it's sent; or the project's worktrees, to run it in one as it is, remove one Cavvy made, or make one. For one
 * of its own, a row more: the branch it starts from.
 */
export function WorktreePicker(p: { /** For a team: always a worktree of its own. */ team?: boolean; cwd: string; branch?: string; /** What a worktree starts from (ProjectInfo.worktreeFrom), "" the folder's own commit; undefined when its server is too old to say. */ base?: string; /** The folder isn't on `branch` any more. */ onMoved: () => void }) {
    const key = () => homeKey(p.cwd, homeOn());
    const [open, setOpen] = createSignal(false);
    /** Opened once: its menu stays, closed. */
    const [opened, setOpened] = createSignal(false);
    const [creating, setCreating] = createSignal<NewWorktreeRequest>();
    const [removing, setRemoving] = createSignal<RemoveWorktreeRequest>();
    let anchor: HTMLButtonElement | undefined;
    // Listed before it opens: the control shows whether this folder is the main checkout or a worktree of it.
    const [listing, { refetch }] = createResource(
        // Home's machine's (rpcFor): the same path on another machine is another folder.
        () => app.conn === "open" && ([p.cwd, homeOn()] as const),
        async ([path, on]): Promise<{ path: string; on?: string; worktrees: WorktreeInfo[]; error?: string }> => {
            try { return { path, on, worktrees: await rpcFor(undefined).call("projects.worktrees", { path }) }; }
            catch (e) { return { path, on, worktrees: [], error: e instanceof Error ? e.message : String(e) }; }
        },
    );
    // Only this folder's, on this machine: another's, kept while this one's loads, would open or branch from that one.
    // Kept out of the menu's Suspense, which would hold the menu back each time they're listed again.
    const here = createMemo(() => (listing()?.path === p.cwd && listing()?.on === homeOn() ? listing() : undefined));
    const main = () => here()?.worktrees.find((w) => w.main);
    const current = () => here()?.worktrees.find((w) => w.current);
    /** On no branch: a worktree is known by its folder. */
    const elsewhere = () => (current() && !current()!.main ? basename(current()!.path) : undefined);
    /** What a worktree made for the next chat starts from with no branch picked. */
    const usual = (): UsualStart =>
        p.base ? { name: p.base, note: "Default", is: `refs/remotes/${p.base}` }
        : p.branch ? { name: p.branch, note: "Current branch", is: `refs/heads/${p.branch}` }
        : { name: elsewhere() ?? current()?.head?.slice(0, 7) ?? "HEAD", note: "Current commit" };
    const start = () => startPicked(p.cwd, homeOn());
    /** The sessions on Home's machine: which worktrees were worked in last. */
    const sessions = () => [...app.sessions, ...app.archived].filter((s) => s.machine === (homeOn() === undefined ? machine : homeOn() || undefined));
    const toggle = () => {
        // Opened, it lists them again (one may have been made or removed elsewhere since), unless that's under way.
        if (!open() && !listing.loading) void refetch();
        if (!open()) void dialogs();
        setOpened(true);
        setOpen(!open());
    };
    // The folder itself, picked: no worktree of its own for the next chat.
    // Home just moved to another folder: as it was until its server has said, so the card doesn't lose a row and gain it.
    const own = createMemo<boolean>((was) => (homeInspected()?.key === key() ? homeOwnWorktree() : was), false);
    const workIn = async (path: string) => {
        setOpen(false);
        const on = homeOn();
        await openProject(path, true);
        if (app.homeCwd === path && homeOn() === on) setHomeDirect(homeKey(path, on));
        requestComposerFocus();
    };
    const startCreating = () => {
        setOpen(false);
        setCreating({ cwd: p.cwd, main: main()!.path, base: p.branch || current()?.head || "" });
    };

    const [starting, setStarting] = createSignal(false);
    const [started, setStarted] = createSignal(false);
    const [branches, setBranches] = createSignal<{ key: string; at?: number; list?: GitBranchList; error?: string }>();
    let startAnchor: HTMLButtonElement | undefined;
    const listBranches = async () => {
        const mine = key(), had = branches();
        if (had?.key === mine && (had.at === undefined || Date.now() - had.at < JUST_LISTED)) return;
        // The ones it had stay while they're listed again.
        setBranches({ key: mine, ...(had?.key === mine ? { list: had.list } : {}) });
        const said = await rpcFor(undefined).call("git.branches", { cwd: p.cwd }).then((list) => ({ list }), (e: unknown) => ({ error: e instanceof Error ? e.message : String(e) }));
        if (branches()?.key !== mine) return;
        setBranches({ key: mine, at: Date.now(), ...said });
        // Switched in a terminal since Home looked: what's shown of it is asked for again.
        if ("list" in said && said.list.current !== p.branch) p.onMoved();
    };
    const theirs = () => (branches()?.key === key() ? branches() : undefined);
    /** Near its control: its menu and the branches are fetched. */
    const near = () => (void homeMenus(), void listBranches());

    return <>
        <div class="home-row" style={p.team ? { display: "none" } : undefined}>
            <span class="home-label">Branch</span>
            <button ref={anchor} class="select home-select" aria-label="Choose worktree" aria-haspopup="dialog" aria-expanded={open()} onPointerEnter={() => void homeMenus()} onFocus={() => void homeMenus()} onClick={toggle}>
                <Show when={own() || (current() && !current()!.main)} fallback={<GitBranch size={14} />}>
                    <FolderGit2 size={14} />
                </Show>
                <span class="select-value">{own() ? (homeMaking() ? "Making a worktree…" : "Own worktree") : p.branch || (elsewhere() ?? "Detached HEAD")}</span>
                <ChevronDown size={13} class="select-caret" />
            </button>
        </div>
        {/* An older server takes no branch to start from. */}
        <Show when={(own() || p.team) && p.base !== undefined}>
            <div class="home-row">
                <span class="home-label">Starts from</span>
                <button ref={startAnchor} class="select home-select" title={start() ? branchName(start()!) : usual().name} aria-label="Choose the branch it starts from" aria-haspopup="dialog" aria-expanded={starting()} onPointerEnter={near} onFocus={near} onClick={() => (near(), setStarted(true), setStarting(!starting()))}>
                    <GitBranch size={14} />
                    <span class="select-value">{start() ? branchName(start()!) : usual().name}</span>
                    <ChevronDown size={13} class="select-caret" />
                </button>
            </div>
        </Show>
        {/* Their own boundary: the card stays as it is while a menu's code comes. */}
        <Suspense>
            <Show when={started()}>
                <StartMenu
                    open={starting() && (own() || Boolean(p.team))} anchor={() => startAnchor} onClose={() => setStarting(false)}
                    usual={usual()} value={start()} branches={theirs()?.list} error={theirs()?.error}
                    onPick={(ref) => (setStarting(false), pickStart(p.cwd, homeOn(), ref), requestComposerFocus())}
                />
            </Show>
            <Show when={opened()}>
                <WorktreeMenu
                    open={open()} anchor={() => anchor} onClose={() => setOpen(false)}
                    worktrees={here()?.worktrees ?? (listing.loading ? undefined : [])} error={here()?.error}
                    sessions={sessions()} home={app.hello?.homeDir}
                    offered={homeOwnOffered()} own={own()}
                    onOwn={() => (setOpen(false), setHomeDirect(undefined), requestComposerFocus())}
                    onPick={(path) => void workIn(path)}
                    onRemove={(w) => (setOpen(false), setRemoving({ cwd: p.cwd, main: main()!.path, worktree: w }))}
                    onCreate={startCreating}
                    onPullRequest={() => (setOpen(false), openGit("openPullRequests"))}
                />
            </Show>
        </Suspense>
        <Show when={creating()}>{(r) => <NewWorktreeDialog request={r()} onClose={() => setCreating(undefined)} />}</Show>
        <Show when={removing()}>{(r) => <RemoveWorktreeDialog request={r()} onClose={() => setRemoving(undefined)} />}</Show>
    </>;
}
