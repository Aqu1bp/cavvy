// One pull request: its header (title, state, branches, Work on it), its stack, and its four tabs. What its parts
// share (the pull request as read, what can be done to it, the ways between tabs) goes down as a context.

import { createEffect, createMemo, createSignal, For, lazy, Match, on, onCleanup, onMount, Show, Switch } from "solid-js";
import { ArrowLeft, ArrowRight, Check, ExternalLink, GitPullRequest, GitPullRequestClosed, GitPullRequestDraft, GitMerge, Lock, MoreHorizontal, Pencil } from "lucide-solid";
import type { GhGuideSpot, GhPrAction, GhPrDetail, GhStack, GitPrWorktree } from "@shared/protocol";
import { Dialog } from "../ui/Dialog";
import { Menu } from "../ui/Menu";
import { Spinner } from "../ui/bits";
import { copyText, openExternal } from "../../lib/platform";
import { plural } from "../../lib/format";
import { checkCounts, checksLine, failureLine, PR_STATE, PR_TONE } from "../../lib/github-format";
import { activate, app, handleFor, toast } from "../../state/app";
import { requestComposerFocus, uncover } from "../../state/ui";
import { askTrust, demo, failureOf, folderLink, gh, keyOf, loadGuide, loadPr, onFolderMachine, prAction, prOf, rateLow, readOnly, seeHead, watch, type Failure } from "../../state/github";
import { folderAt, openPrSession } from "../GitBranches";
import type { RemoveWorktreeRequest } from "../WorktreeDialogs";
import { focusSoon, Refused, Writer } from "./bits";
import { Checks } from "./Checks";
import { PrContext, type PrView } from "./context";
import { orToast, Timeline } from "./Conversation";
import { Files, type FileJump } from "./Files";
import { Guide, guideStops } from "./Guide";
import { pageKeys } from "./keys";
import { MergeBox } from "./MergeBox";
import { back, go, openNumber, place, type PrTab } from "./nav";
import { ReviewDialog } from "./Review";
import { Assignees, Labels, Linked, Milestone, Reviewers, SideBlock } from "./Side";

const RemoveWorktreeDialog = lazy(() => import("../WorktreeDialogs").then((m) => ({ default: m.RemoveWorktreeDialog })));

export function StateIcon(p: { state: GhPrDetail["state"]; size?: number }) {
    const s = p.size ?? 14;
    return (
        <Switch fallback={<GitPullRequest size={s} />}>
            <Match when={p.state === "draft"}>
                <GitPullRequestDraft size={s} />
            </Match>
            <Match when={p.state === "merged"}>
                <GitMerge size={s} />
            </Match>
            <Match when={p.state === "closed"}>
                <GitPullRequestClosed size={s} />
            </Match>
        </Switch>
    );
}

/** `main ← #11 ← #12 ← #13`: the stack, this one marked; each opens. */
function StackStrip(p: { stack: GhStack; number: number }) {
    return (
        <nav class="gh-stack" aria-label="Stacked pull requests">
            <code class="gh-stack-base">{p.stack.base}</code>
            <For each={p.stack.entries}>
                {(e) => (
                    <>
                        <ArrowLeft size={12} class="gh-stack-arrow" aria-hidden="true" />
                        <button class="gh-stack-pr" classList={{ on: e.number === p.number }} aria-current={e.number === p.number ? "page" : undefined} title={`${e.title} · ${PR_STATE[e.state]}`} onClick={() => e.number !== p.number && openNumber(e.number, "pr")}>
                            <span class="gh-check-icon" data-state={e.state}>
                                <StateIcon state={e.state} size={12} />
                            </span>
                            #{e.number}
                        </button>
                    </>
                )}
            </For>
        </nav>
    );
}

/** Edit base: the branch it merges into. */
function BaseDialog(p: { base: string; onClose: () => void; onSave: (base: string) => Promise<unknown> }) {
    const [value, setValue] = createSignal(p.base);
    const [busy, setBusy] = createSignal(false);
    const [failure, setFailure] = createSignal<string>();
    const save = async () => {
        const base = value().trim();
        if (!base || base === p.base || busy()) return;
        setBusy(true);
        setFailure(undefined);
        try {
            await p.onSave(base);
            p.onClose();
        } catch (e) {
            setFailure(failureOf(e).message);
        } finally {
            setBusy(false);
        }
    };
    return (
        <Dialog
            open
            onClose={() => !busy() && p.onClose()}
            title="Change the base branch?"
            width={400}
            footer={
                <>
                    <button class="btn" disabled={busy()} onClick={() => p.onClose()}>
                        Cancel
                    </button>
                    <button class="btn btn-primary" disabled={busy() || !value().trim() || value().trim() === p.base} onClick={() => void save()}>
                        Change base
                    </button>
                </>
            }
        >
            <label class="field">
                <span class="field-label">Base branch</span>
                <input class="input mono" ref={focusSoon} value={value()} spellcheck={false} disabled={busy()} onInput={(e) => setValue(e.currentTarget.value)} onKeyDown={(e) => e.key === "Enter" && void save()} />
            </label>
            <Refused message={failure()} />
        </Dialog>
    );
}

export function PullRequest(p: { number: number; tab: PrTab }) {
    const state = () => prOf(p.number);
    const repo = gh.repo!;
    // What was read last shows at once; it's read again as it opens.
    onMount(() => void loadPr(p.number));
    // While it's on screen the server keeps it up to date; hidden or left, it stops.
    onMount(() => {
        const seen = () => void watch(repo, p.number, document.visibilityState === "visible");
        seen();
        document.addEventListener("visibilitychange", seen);
        onCleanup(() => {
            document.removeEventListener("visibilitychange", seen);
            void watch(repo, p.number, false);
        });
    });
    onMount(() => {
        const was = pageKeys.r;
        // (With the guide, when it's on screen or was refused for want of a model: one may have been set up since.)
        const read = () => {
            void loadPr(p.number);
            if (p.tab === "guide" || prOf(p.number)?.guide?.error?.code === "no_model") void loadGuide(p.number);
        };
        pageKeys.r = read;
        pageKeys.tab = (n) => go({ tab: (["conversation", "files", "checks", "guide"] as const)[n - 1] });
        onCleanup(() => {
            if (pageKeys.r === read) pageKeys.r = was;
            delete pageKeys.tab;
        });
    });
    return (
        <Show
            when={state()?.detail}
            fallback={
                <div class="blank selectable gh-detail-blank">
                    <Show when={state()?.error} fallback={<Spinner size={16} class="blank-spinner" />}>
                        {(e) => (
                            <>
                                <p class="blank-title" role="alert">
                                    {e().code === "not_found" ? `#${p.number} isn't in ${repo}, or you can't see it.` : e().message}
                                </p>
                                <Show when={e().code !== "not_found"}>
                                    <button class="btn btn-sm" onClick={() => void loadPr(p.number)}>
                                        Try again
                                    </button>
                                </Show>
                            </>
                        )}
                    </Show>
                </div>
            }
        >
            {(detail) => <Loaded number={p.number} tab={p.tab} pr={detail()} />}
        </Show>
    );
}

function Loaded(p: { number: number; tab: PrTab; pr: GhPrDetail }) {
    const pr = () => p.pr;
    const [reviewing, setReviewing] = createSignal(false);
    const [jump, setJump] = createSignal<FileJump>();
    const [tourAt, setTourAt] = createSignal<number>();
    const [removing, setRemoving] = createSignal<RemoveWorktreeRequest>();
    const [editingBase, setEditingBase] = createSignal(false);
    const [working, setWorking] = createSignal(false);
    let jumps = 0;
    const openFile: PrView["openFile"] = (path, at) => {
        setJump({ path, ...at, n: ++jumps });
        go({ tab: "files" });
    };
    const newCommits = () => {
        const seen = prOf(p.number)?.seen;
        if (!seen || seen.head === pr().head.sha) return 0;
        const n = pr().commits - seen.commits;
        return n > 0 ? n : -1;
    };

    /** The worktree the pull request is checked out in, made if there's none (the demo has no repository to make one in). */
    const worktree = async (): Promise<GitPrWorktree> => {
        const w = gh.where!;
        if (demo) return { path: w.cwd, branch: pr().head.ref, pr: { number: pr().number, title: pr().title, url: pr().url, state: pr().state } };
        return folderLink().call("git.prWorktree", { cwd: w.cwd, ...(w.sessionId ? { sessionId: w.sessionId } : {}), pr: pr().url });
    };
    /** Work on it: a session in its worktree, the one already there if there is one; `more` goes in its message box. */
    const workOn = async (more = "", asked?: string) => {
        if (working()) return;
        setWorking(true);
        try {
            const made = await worktree();
            const there = app.sessions.filter((s) => s.cwd === made.path && !s.archived && onFolderMachine(s)).sort((a, b) => b.updatedAt - a.updatedAt)[0];
            if (there && !demo) {
                uncover();
                await activate(there.id);
                // Into its message box, after what's typed there, as what a session hands back to it is: there once the
                // session is open, shown or not yet.
                if (more) handleFor(there.id)?.addDraft({ text: more, after: true });
                requestComposerFocus();
            } else {
                // The page stays until the session opens: a dismissed trust prompt leaves it as it was.
                await openPrSession(made, folderAt(gh.where!.sessionId), more, uncover);
            }
        } catch (e) {
            // Git can't run in the folder it names until it's trusted: trusted (the prompt does it), then again; once a
            // folder (refused again, it's said).
            const f = failureOf(e);
            if (f.code === "needs_trust" && f.folder && f.folder !== asked) askTrust(f.folder, () => void workOn(more, f.folder), f.message);
            else toast(f.message, "error");
        } finally {
            setWorking(false);
        }
    };

    const merged = async (branchKept: boolean) => {
        const n = pr().number;
        const branch = pr().head.ref;
        let action: { label: string; run: () => void } | undefined;
        try {
            const cwd = gh.where!.cwd;
            const list = demo ? [] : await folderLink().call("projects.worktrees", { path: cwd });
            const mine = list.find((w) => w.branch === branch && w.managed && !w.main && w.exists);
            const main = list.find((w) => w.main);
            if (mine && main) action = { label: "Remove worktree", run: () => void setRemoving({ cwd, main: main.path, worktree: mine }) };
        } catch {
            // No worktrees listed: the toast says it merged, without the offer.
        }
        toast(branchKept ? `Merged #${n} · branch kept` : `Merged #${n}`, "success", action);
    };

    // Its repository, for good: something done later than it was offered (an Undo) is still done to this one.
    const repo = p.pr.repo;
    const view: PrView = {
        number: p.number,
        pr,
        act: (action: GhPrAction) => prAction(p.number, action, repo),
        readOnly,
        workOn: (message) => void workOn(message),
        send: (text) => void workOn(text),
        openTab: (tab) => go({ tab }),
        openFile,
        review: () => setReviewing(true),
        // Read first: a refusal can be the first the window hears of the new commits.
        showChanges: () =>
            void loadPr(p.number).finally(() => {
                // Only where it was asked: the page may be on another pull request, or another repository, by now.
                const at = place();
                if (at?.kind !== "pr" || at.number !== p.number || gh.repo !== repo) return;
                seeHead(p.number);
                go({ tab: "files" });
            }),
        newCommits,
    };

    // GitHub is still working out whether it merges ("Checking…"): read again shortly, a few times, then leave it to
    // the minute's look and R.
    let checks = 0;
    createEffect(() => {
        // Each read, the same answer or not, is looked at.
        void pr().fetchedAt;
        if (!pr().merge.blockers.includes("checking") || checks >= 3 || rateLow()) return;
        const t = setTimeout(() => (checks++, void loadPr(p.number)), 2500 * (checks + 1));
        onCleanup(() => clearTimeout(t));
    });

    // ---- The guide's tour through Files
    const stops = () => guideStops(p.number);
    const tour = createMemo(() => {
        const at = tourAt();
        const s = at === undefined ? undefined : stops()[at];
        return s && at !== undefined ? { at: at + 1, of: stops().length, title: s.title } : undefined;
    });
    const openStop = (i: number, spot?: GhGuideSpot) => {
        const s = stops()[i];
        const to = spot ?? s?.spots[0];
        if (!s || !to) return;
        setTourAt(i);
        setJump({ path: to.path, line: to.start, end: to.end, side: to.side, n: ++jumps });
        go({ tab: "files" });
    };
    const moveTour = (by: 1 | -1) => {
        const at = tourAt();
        if (at === undefined) return;
        const to = at + by;
        if (to >= 0 && to < stops().length) openStop(to);
    };
    // Another head's guide has other stops.
    createEffect(on(() => pr().head.sha, () => setTourAt(undefined), { defer: true }));

    // ---- The header
    const [editingTitle, setEditingTitle] = createSignal(false);
    const [title, setTitle] = createSignal("");
    const [titleFailure, setTitleFailure] = createSignal<Failure>();
    const saveTitle = async () => {
        const t = title().trim();
        if (!t || t === pr().title) return setEditingTitle(false);
        try {
            await view.act({ kind: "edit", title: t });
            setEditingTitle(false);
        } catch (e) {
            setTitleFailure(failureOf(e));
        }
    };
    const [menu, setMenu] = createSignal(false);
    let menuBtn: HTMLButtonElement | undefined;
    const pick = (run: () => void) => (setMenu(false), run());
    const may = () => pr().viewer.canUpdate && !readOnly();
    const headName = () => (pr().head.fork ? (pr().head.repo ? `${pr().head.repo!.split("/")[0]}:${pr().head.ref}` : "a deleted fork") : pr().head.ref);
    const counts = createMemo(() => checkCounts(pr().checks));
    const closeIt = (open: boolean) =>
        void view.act({ kind: "state", open }).then(
            () => toast(open ? `Reopened #${pr().number}` : `Closed #${pr().number}`, "info", { label: "Undo", run: () => orToast(view.act({ kind: "state", open: !open })) }),
            (e) => toast(failureOf(e).message, "error"),
        );
    const draftsNote = () => {
        const n = pr().pendingReview?.comments ?? 0;
        return pr().pendingReview ? (n ? `Your review has ${plural(n, "draft comment")}.` : "You have a review in progress.") : undefined;
    };

    return (
        <PrContext.Provider value={view}>
            <div class="gh-one" data-tab={p.tab}>
                <header class="gh-head">
                    <div class="gh-head-title">
                        <button class="icon-btn gh-back" aria-label="Back to the list" title="Back to the list (Esc)" onClick={back}>
                            <ArrowLeft size={16} />
                        </button>
                        <Show
                            when={!editingTitle()}
                            fallback={
                                <form class="gh-title-edit" onSubmit={(e) => (e.preventDefault(), void saveTitle())}>
                                    <input class="input" ref={focusSoon} value={title()} aria-label="Title" onInput={(e) => setTitle(e.currentTarget.value)} onKeyDown={(e) => e.key === "Escape" && (e.preventDefault(), e.stopPropagation(), setEditingTitle(false))} />
                                    <button type="submit" class="btn btn-sm btn-primary">
                                        Save
                                    </button>
                                    <button type="button" class="btn btn-sm" onClick={() => setEditingTitle(false)}>
                                        Cancel
                                    </button>
                                </form>
                            }
                        >
                            <h2 class="gh-title selectable">
                                {pr().title} <span class="gh-num">#{pr().number}</span>
                            </h2>
                            <Show when={may()}>
                                <button class="icon-btn icon-btn-sm gh-title-pencil" aria-label="Edit the title" title="Edit the title" onClick={() => (setTitle(pr().title), setTitleFailure(undefined), setEditingTitle(true))}>
                                    <Pencil size={13} />
                                </button>
                            </Show>
                        </Show>
                    </div>
                    <Refused message={editingTitle() ? titleFailure()?.message : undefined} />
                    <div class="gh-head-meta">
                        <span class="tag gh-state" data-tone={PR_TONE[pr().state] === "muted" ? undefined : PR_TONE[pr().state]}>
                            <StateIcon state={pr().state} size={12} />
                            {PR_STATE[pr().state]}
                        </span>
                        <Show when={pr().locked}>
                            <span class="tag">
                                <Lock size={11} /> Locked
                            </span>
                        </Show>
                        <span class="gh-head-who selectable">
                            <span class="gh-who">{pr().author}</span>
                            <span class="gh-branches">
                                <Show when={pr().head.fork} fallback={<code title={pr().head.deleted ? "The branch is gone" : undefined}>{headName()}</code>}>
                                    <span>from</span> <code>{headName()}</code>
                                </Show>
                                <ArrowRight size={12} aria-label="into" />
                                <code>{pr().base.ref}</code>
                            </span>
                        </span>
                        <span class="grow" />
                        <button class="btn btn-sm" disabled={working()} onClick={() => void workOn()} title="Check it out in a worktree and open a session there">
                            <Show when={working()}>
                                <Spinner size={12} />
                            </Show>
                            Work on it
                        </button>
                        <button class="btn btn-sm" onClick={() => void openExternal(pr().url)}>
                            <ExternalLink size={13} /> Open on GitHub
                        </button>
                        <button ref={menuBtn} class="icon-btn" aria-label="More" title="More" aria-haspopup="menu" aria-expanded={menu()} onClick={() => setMenu(!menu())}>
                            <MoreHorizontal size={16} />
                        </button>
                        <Menu label="Pull request actions" class="menu" open={menu()} anchor={() => menuBtn} onClose={() => setMenu(false)} align="end" offset={4} width={210}>
                            <button role="menuitem" class="menu-item" onClick={() => pick(() => void copyText(pr().url).then((ok) => ok && toast("Link copied", "success")))}>
                                <span class="menu-item-name">Copy link</span>
                            </button>
                            <Show when={may() && (pr().state === "open" || pr().state === "draft")}>
                                <button role="menuitem" class="menu-item" onClick={() => pick(() => orToast(view.act({ kind: "draftState", draft: pr().state !== "draft" })))}>
                                    <span class="menu-item-name">{pr().state === "draft" ? "Ready for review" : "Convert to draft"}</span>
                                </button>
                                <button role="menuitem" class="menu-item" onClick={() => pick(() => setEditingBase(true))}>
                                    <span class="menu-item-name">Edit base</span>
                                </button>
                            </Show>
                            <Show when={may() && pr().state !== "merged"}>
                                <div class="menu-sep" />
                                <button role="menuitem" class="menu-item" data-danger={pr().state !== "closed" || undefined} onClick={() => pick(() => closeIt(pr().state === "closed"))}>
                                    <span class="menu-item-name">{pr().state === "closed" ? "Reopen" : "Close"}</span>
                                </button>
                            </Show>
                        </Menu>
                    </div>
                    <Show when={pr().stack && pr().stack!.entries.length > 1}>
                        <StackStrip stack={pr().stack!} number={pr().number} />
                    </Show>
                    <nav class="gh-tabs" role="tablist" aria-label="Pull request">
                        <button role="tab" aria-selected={p.tab === "conversation"} class="gh-tab" onClick={() => go({ tab: "conversation" })}>
                            Conversation
                        </button>
                        <button role="tab" aria-selected={p.tab === "files"} class="gh-tab" onClick={() => go({ tab: "files" })}>
                            Files <span class="gh-tab-n num">{pr().changedFiles}</span>
                        </button>
                        <button role="tab" aria-selected={p.tab === "checks"} class="gh-tab" onClick={() => go({ tab: "checks" })}>
                            Checks
                            <Show when={counts().passing}>
                                <span class="gh-tab-n num" data-group="passing">
                                    <Check size={11} stroke-width={3} aria-label="passing" />
                                    {counts().passing}
                                </span>
                            </Show>
                            <Show when={counts().failing}>
                                <span class="gh-tab-n num" data-group="failing">
                                    <span aria-label="failing">✕</span>
                                    {counts().failing}
                                </span>
                            </Show>
                            <Show when={counts().pending}>
                                <span class="gh-tab-n num" data-group="pending">
                                    <span aria-label="pending">●</span>
                                    {counts().pending}
                                </span>
                            </Show>
                        </button>
                        <button role="tab" aria-selected={p.tab === "guide"} class="gh-tab" onClick={() => go({ tab: "guide" })}>
                            Guide
                        </button>
                    </nav>
                </header>
                {/* What's shown isn't being kept up to date, and why. */}
                <Show when={prOf(p.number)?.behind}>
                    {(f) => (
                        <p class="gh-banner" data-tone="amber" role="status">
                            {failureLine(f())}
                        </p>
                    )}
                </Show>
                <Switch>
                    <Match when={p.tab === "conversation"}>
                        <div class="gh-talk gh-scroll">
                            <div class="gh-talk-main">
                                <Timeline
                                    subject={pr().id}
                                    author={pr().author}
                                    createdAt={pr().createdAt}
                                    body={pr().body}
                                    reactions={pr().reactions}
                                    canEditBody={may()}
                                    readOnly={readOnly()}
                                    items={pr().timeline}
                                    more={pr().timelineMore}
                                    url={pr().url}
                                    threads={pr().threads}
                                    talk={(a) => view.act(a)}
                                />
                                <Show when={!readOnly()}>
                                    <Show when={pr().viewer.canComment} fallback={<Show when={pr().locked}><p class="gh-locked">This conversation is locked.</p></Show>}>
                                        <Writer
                                            id={`comment:${keyOf(pr().repo, pr().number)}`}
                                            label="Comment"
                                            rows={3}
                                            note={draftsNote()}
                                            buttons={[
                                                ...(pr().pendingReview ? [{ label: "Submit review…", always: true, keeps: true, run: () => void setReviewing(true) }] : []),
                                                { label: "Comment", primary: true, run: (body: string) => view.act({ kind: "comment", body }) },
                                            ]}
                                        />
                                    </Show>
                                </Show>
                            </div>
                            <aside class="gh-side" aria-label="Details">
                                <Reviewers number={pr().number} reviewers={pr().reviewers} author={pr().author} can={may()} change={(c) => view.act({ kind: "reviewers", ...c })} />
                                <Assignees number={pr().number} assignees={pr().assignees} can={may()} change={(c) => view.act({ kind: "assignees", ...c })} />
                                <Labels labels={pr().labels} can={may()} change={(c) => view.act({ kind: "labels", ...c })} />
                                <Milestone milestone={pr().milestone} can={may()} set={(number) => view.act({ kind: "milestone", number })} />
                                <Linked title="Closes" issues={pr().closes} />
                                <Show when={pr().checks.items.length}>
                                    <SideBlock title="Checks">
                                        <button class="gh-linked" onClick={() => go({ tab: "checks" })}>
                                            <span class="gh-check-icon" data-group={counts().failing ? "failing" : counts().pending ? "pending" : "passing"}>●</span>
                                            <span class="truncate">{checksLine(pr().checks)}</span>
                                        </button>
                                    </SideBlock>
                                </Show>
                                <Show when={!may() && !readOnly() && pr().viewer.cannotUpdate?.length}>
                                    <p class="gh-side-none selectable">{pr().viewer.cannotUpdate![0]}</p>
                                </Show>
                                <MergeBox onMerged={(kept) => void merged(kept)} />
                            </aside>
                        </div>
                    </Match>
                    <Match when={p.tab === "files"}>
                        <Files jump={jump()} tour={tour()} onTour={moveTour} onEndTour={() => setTourAt(undefined)} />
                    </Match>
                    <Match when={p.tab === "checks"}>
                        <Checks />
                    </Match>
                    <Match when={p.tab === "guide"}>
                        <Guide at={tourAt()} onPick={setTourAt} onOpen={openStop} onFile={(path) => openFile(path)} />
                    </Match>
                </Switch>
                <Show when={reviewing()}>
                    <ReviewDialog onClose={() => setReviewing(false)} />
                </Show>
                <Show when={editingBase()}>
                    <BaseDialog base={pr().base.ref} onClose={() => setEditingBase(false)} onSave={(base) => view.act({ kind: "edit", base })} />
                </Show>
                <Show when={removing()}>{(r) => <RemoveWorktreeDialog request={r()} onClose={() => setRemoving(undefined)} />}</Show>
            </div>
        </PrContext.Provider>
    );
}
