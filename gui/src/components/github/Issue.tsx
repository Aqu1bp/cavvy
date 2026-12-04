// One issue: its title and state, the conversation, and on the side who it's assigned to, its labels, milestone
// and the pull requests linked to it. Close has its reasons; Work on it starts a session on a new branch.

import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { ArrowLeft, ChevronDown, CircleCheck, CircleDot, CircleSlash, ExternalLink, Lock, MoreHorizontal, Pencil } from "lucide-solid";
import type { GhIssueAction, GhIssueDetail, GhIssueReason, GhIssueSummary } from "@shared/protocol";
import { Dialog } from "../ui/Dialog";
import { Menu } from "../ui/Menu";
import { Spinner } from "../ui/bits";
import { copyText, openExternal } from "../../lib/platform";
import { issueState, issueTone } from "../../lib/github-format";
import { activate, app, createSession, setApp, toast } from "../../state/app";
import { requestComposerFocus, uncover } from "../../state/ui";
import { askTrust, demo, failureOf, gh, issueAction, issueOf, issueWorktree, keyOf, loadIssue, onFolderMachine, readOnly } from "../../state/github";
import { folderAt } from "../GitBranches";
import { focusSoon, Refused, Writer } from "./bits";
import { orToast, Timeline } from "./Conversation";
import { pageKeys } from "./keys";
import { back, openNumber } from "./nav";
import { PickNumber } from "./PickNumber";
import { Assignees, Labels, Linked, Milestone, SideBlock } from "./Side";

export function IssueIcon(p: { state: "open" | "closed"; reason?: GhIssueReason; size?: number }) {
    const s = p.size ?? 14;
    return (
        <Show when={p.state === "closed"} fallback={<CircleDot size={s} />}>
            <Show when={p.reason === "not_planned" || p.reason === "duplicate"} fallback={<CircleCheck size={s} />}>
                <CircleSlash size={s} />
            </Show>
        </Show>
    );
}

/** Close as duplicate…: which issue it duplicates, picked from the open ones (or any, by its number or link). Picking closes. */
function DuplicateDialog(p: { number: number; onClose: () => void; onPick: (n: number) => Promise<unknown> }) {
    const [text, setText] = createSignal("");
    const [busy, setBusy] = createSignal(false);
    const [failure, setFailure] = createSignal<string>();
    const close = async (n: number) => {
        if (busy()) return;
        setBusy(true);
        setFailure(undefined);
        try {
            await p.onPick(n);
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
            title="Which issue does it duplicate?"
            width={480}
            class="gh-pick-dialog"
            footer={
                <button class="btn" disabled={busy()} onClick={() => p.onClose()}>
                    Cancel
                </button>
            }
        >
            <PickNumber
                kind="issue"
                label="The issue it duplicates"
                text={text}
                setText={(t) => (setText(t), setFailure(undefined))}
                not={p.number}
                byNumber={(n) => `Close as duplicate of #${n}`}
                icon={(i) => <IssueIcon state={(i as GhIssueSummary).state} reason={(i as GhIssueSummary).reason} size={14} />}
                onPick={(n) => void close(n)}
                busy={busy()}
            />
            <Refused message={failure()} />
        </Dialog>
    );
}

export function Issue(p: { number: number }) {
    const state = () => issueOf(p.number);
    const repo = gh.repo!;
    onMount(() => {
        void loadIssue(p.number);
        const was = pageKeys.r;
        const read = () => void loadIssue(p.number);
        pageKeys.r = read;
        onCleanup(() => {
            if (pageKeys.r === read) pageKeys.r = was;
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
                                    <button class="btn btn-sm" onClick={() => void loadIssue(p.number)}>
                                        Try again
                                    </button>
                                </Show>
                            </>
                        )}
                    </Show>
                </div>
            }
        >
            {(detail) => <Loaded issue={detail()} />}
        </Show>
    );
}

function Loaded(p: { issue: GhIssueDetail }) {
    const issue = () => p.issue;
    const n = () => issue().number;
    // Its repository, for good: an Undo is done to this issue, whichever repository the page is on by then.
    const repo = p.issue.repo;
    const number = p.issue.number;
    const act = (action: GhIssueAction) => issueAction(number, action, repo);
    const v = () => issue().viewer;
    const off = readOnly;
    const [editingTitle, setEditingTitle] = createSignal(false);
    const [title, setTitle] = createSignal("");
    const [titleFailure, setTitleFailure] = createSignal<string>();
    const [menu, setMenu] = createSignal<"more" | "close">();
    const [duplicate, setDuplicate] = createSignal(false);
    const [working, setWorking] = createSignal(false);
    let moreBtn: HTMLButtonElement | undefined;
    let closeBtn: HTMLButtonElement | undefined;
    const saveTitle = async () => {
        const t = title().trim();
        if (!t || t === issue().title) return setEditingTitle(false);
        try {
            await act({ kind: "edit", title: t });
            setEditingTitle(false);
        } catch (e) {
            setTitleFailure(failureOf(e).message);
        }
    };
    const close = (reason: GhIssueReason, duplicateOf?: number) =>
        act({ kind: "state", open: false, reason, ...(duplicateOf !== undefined ? { duplicateOf } : {}) }).then(() =>
            toast(`Closed #${n()}`, "info", { label: "Undo", run: () => orToast(act({ kind: "state", open: true })) }),
        );
    const pickClose = (reason: GhIssueReason) => {
        setMenu(undefined);
        orToast(close(reason));
    };

    /**
     * A new session in the issue's worktree, its message box naming the issue. A worktree with project configuration
     * of its own is asked about first (as a pull request's is, openPrSession): trusted or opened without it, the
     * session; dismissed, nothing (the worktree stays, and Work on it asks again).
     */
    const startIn = async (made: { path: string; issue: { number: number; title: string; url: string } }, at: ReturnType<typeof folderAt>, author: string): Promise<void> => {
        try {
            const h = await createSession(made.path, at);
            setApp("activeId", h.id);
            // The description isn't put there as your words: the agent reads it with GetIssue, which marks it as someone else's.
            h.addDraft({ text: `Issue #${made.issue.number}: ${made.issue.title} (opened by @${author})\n${made.issue.url}\n\n` });
            uncover();
            requestComposerFocus();
        } catch (e) {
            if (failureOf(e).code !== "needs_trust") throw e;
            askTrust(made.path, () => void startIn(made, at, author).catch((e) => toast(failureOf(e).message, "error")));
        }
    };

    /** A session on the issue: a worktree on a new branch (one already on it is opened as it is), its message box naming the issue. */
    const workOn = async (trust?: string) => {
        if (working()) return;
        setWorking(true);
        const w = gh.where!;
        try {
            const at = folderAt(w.sessionId);
            if (trust) await at.link.call("projects.trust", { path: trust, trust: true });
            const made = demo ? { path: w.cwd, branch: "", issue: { number: n(), title: issue().title, url: issue().url } } : await issueWorktree(n());
            const there = made.reused ? app.sessions.filter((s) => s.cwd === made.path && !s.archived && onFolderMachine(s)).sort((a, b) => b.updatedAt - a.updatedAt)[0] : undefined;
            if (there) {
                uncover();
                await activate(there.id);
                requestComposerFocus();
            } else await startIn(made, at, issue().author);
        } catch (e) {
            // The repository's folder isn't trusted (Git runs its configured programs): trusted first, then again. (However the refusal
            // came: the page's calls hand on a plain failure, the window's own an RpcError.)
            const f = failureOf(e);
            if (f.code === "needs_trust" && f.folder && !trust) askTrust(f.folder, () => void workOn(f.folder));
            else toast(f.message, "error");
        } finally {
            setWorking(false);
        }
    };

    return (
        <div class="gh-one gh-issue">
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
                            {issue().title} <span class="gh-num">#{n()}</span>
                        </h2>
                        <Show when={v().canUpdate && !off()}>
                            <button class="icon-btn icon-btn-sm gh-title-pencil" aria-label="Edit the title" title="Edit the title" onClick={() => (setTitle(issue().title), setTitleFailure(undefined), setEditingTitle(true))}>
                                <Pencil size={13} />
                            </button>
                        </Show>
                    </Show>
                </div>
                <Refused message={editingTitle() ? titleFailure() : undefined} />
                <div class="gh-head-meta">
                    <span class="tag gh-state" data-tone={issueTone(issue().state, issue().reason) === "muted" ? undefined : issueTone(issue().state, issue().reason)}>
                        <IssueIcon state={issue().state} reason={issue().reason} size={12} />
                        {issueState(issue().state, issue().reason)}
                    </span>
                    <Show when={issue().locked}>
                        <span class="tag">
                            <Lock size={11} /> Locked
                        </span>
                    </Show>
                    <span class="gh-head-who selectable">
                        <span class="gh-who">{issue().author}</span>
                    </span>
                    <span class="grow" />
                    <Show when={issue().state === "open"}>
                        <button class="btn btn-sm" disabled={working()} onClick={() => void workOn()} title="Start a session on it, in a worktree on a new branch">
                            <Show when={working()}>
                                <Spinner size={12} />
                            </Show>
                            Work on it
                        </button>
                    </Show>
                    <button class="btn btn-sm" onClick={() => void openExternal(issue().url)}>
                        <ExternalLink size={13} /> Open on GitHub
                    </button>
                    <button ref={moreBtn} class="icon-btn" aria-label="More" title="More" aria-haspopup="menu" aria-expanded={menu() === "more"} onClick={() => setMenu(menu() === "more" ? undefined : "more")}>
                        <MoreHorizontal size={16} />
                    </button>
                    <Menu label="Issue actions" class="menu" open={menu() === "more"} anchor={() => moreBtn} onClose={() => setMenu(undefined)} align="end" offset={4} width={190}>
                        <button role="menuitem" class="menu-item" onClick={() => (setMenu(undefined), void copyText(issue().url).then((ok) => ok && toast("Link copied", "success")))}>
                            <span class="menu-item-name">Copy link</span>
                        </button>
                    </Menu>
                </div>
            </header>
            <div class="gh-talk gh-scroll">
                <div class="gh-talk-main">
                    <Timeline
                        subject={issue().id}
                        author={issue().author}
                        createdAt={issue().createdAt}
                        body={issue().body}
                        reactions={issue().reactions}
                        canEditBody={v().canUpdate && !off()}
                        readOnly={off()}
                        items={issue().timeline}
                        more={issue().timelineMore}
                        url={issue().url}
                        talk={(a) => act(a)}
                    />
                    <Show when={!off()}>
                        <Show when={v().canComment} fallback={<Show when={issue().locked}><p class="gh-locked">This conversation is locked.</p></Show>}>
                            <Writer id={`comment:${keyOf(issue().repo, n())}`} label="Comment" rows={3} buttons={[{ label: "Comment", primary: true, run: (body: string) => act({ kind: "comment", body }) }]} />
                        </Show>
                        <div class="gh-issue-actions">
                            <Show when={issue().state === "open" && v().canClose}>
                                <button ref={closeBtn} class="btn btn-sm" aria-haspopup="menu" aria-expanded={menu() === "close"} onClick={() => setMenu(menu() === "close" ? undefined : "close")}>
                                    Close <ChevronDown size={13} />
                                </button>
                                <Menu label="Close" class="menu" open={menu() === "close"} anchor={() => closeBtn} onClose={() => setMenu(undefined)} align="start" offset={4} width={220}>
                                    <button role="menuitem" class="menu-item" onClick={() => pickClose("completed")}>
                                        <span class="menu-item-name">Close as completed</span>
                                    </button>
                                    <button role="menuitem" class="menu-item" onClick={() => pickClose("not_planned")}>
                                        <span class="menu-item-name">Close as not planned</span>
                                    </button>
                                    <button role="menuitem" class="menu-item" onClick={() => (setMenu(undefined), setDuplicate(true))}>
                                        <span class="menu-item-name">Close as duplicate…</span>
                                    </button>
                                </Menu>
                            </Show>
                            <Show when={issue().state === "closed" && v().canReopen}>
                                <button class="btn btn-sm" onClick={() => orToast(act({ kind: "state", open: true }))}>
                                    Reopen
                                </button>
                            </Show>
                        </div>
                    </Show>
                </div>
                <aside class="gh-side" aria-label="Details">
                    <Assignees assignees={issue().assignees} can={v().canAssign && !off()} change={(c) => act({ kind: "assignees", ...c })} />
                    <Labels labels={issue().labels} can={v().canLabel && !off()} change={(c) => act({ kind: "labels", ...c })} />
                    <Milestone milestone={issue().milestone} can={v().canSetMilestone && !off()} set={(number) => act({ kind: "milestone", number })} />
                    <Show when={issue().duplicateOf}>
                        {(d) => (
                            <SideBlock title="Duplicate of">
                                <button class="gh-linked" title={d().title} onClick={() => openNumber(d().number, "issue")}>
                                    <span class="gh-num">#{d().number}</span>
                                    <span class="truncate">{d().title}</span>
                                </button>
                            </SideBlock>
                        )}
                    </Show>
                    <Linked title="Pull requests" prs={issue().linkedPrs} />
                    <Show when={!v().canUpdate && !off() && v().cannotUpdate?.length}>
                        <p class="gh-side-none selectable">{v().cannotUpdate![0]}</p>
                    </Show>
                </aside>
            </div>
            <Show when={duplicate()}>
                <DuplicateDialog number={number} onClose={() => setDuplicate(false)} onPick={(of) => close("duplicate", of)} />
            </Show>
        </div>
    );
}
