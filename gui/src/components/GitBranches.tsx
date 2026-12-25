// The session's branch in its title bar, with how far it is ahead of and behind its upstream (from what was last
// fetched: no network), and the branch dialog it opens: Fetch, Pull (fast-forward only), switch to a local or remote
// branch, or create one at HEAD. A chunk of its own: the title bar shows the plain branch until it's loaded.

import { createEffect, createMemo, createResource, createSignal, For, on, Show } from "solid-js";
import { syncReadSkipped } from "../lib/branch-sync";
import { ArrowDown, ArrowUp, CloudDownload, FolderGit2, GitBranch, GitPullRequest, Search } from "lucide-solid";
import type { GitBranchEntry, GitBranchList, GitPrListInfo, GitPrWorktree, GitSyncInfo, WorkingIn } from "@shared/protocol";
import { workingBranch } from "../lib/working-in";
import { RpcError } from "../lib/rpc";
import type { SessionHandle } from "../state/app";
import { activate } from "../state/navigation";
import { app, homeOn, linkedMachine, machineFor, machineOf, requestTrust, rowOf, rpc, setApp } from "../state/app";
import { connFor } from "../state/machines";
import { createSession, homeAt, homeKey, setHomeDirect, type HomeAt } from "../state/home";
import { handleFor, homeFolderOf } from "../state/handles";
import { toast } from "../state/toasts";
import { newSession, openProject } from "../state/actions";
import { changedOutside, refreshGitChanges, sessionReadReady } from "../state/changes";
import { withShortcut } from "../state/keybindings";
import { gitDialog, requestComposerFocus, setGitDialog } from "../state/ui";
import { ago, plural, tildify } from "@words/format";
import { openExternal } from "../lib/platform";
import { Dialog } from "./ui/Dialog";
import { Spinner } from "./ui/bits";
import "../styles/palette-dialogs.css";

/** Bumped after a fetch, pull, switch or new branch: every chip reads its counts again. */
const [moved, setMoved] = createSignal(0);
export const afterGit = () => {
    setMoved((n) => n + 1);
    refreshGitChanges();
};

/**
 * The machine the dialog's folder is on, as it was when the dialog opened: the session's (another machine's, opened
 * here), else Home's. `link` takes its calls; a pull request's session is made there too.
 */
export function folderAt(sessionId: string | undefined): HomeAt & { link: typeof rpc } {
    const home = homeAt();
    const at = sessionId === undefined ? home : { ...home, there: linkedMachine(sessionId) };
    return { ...at, link: at.there?.link ?? rpc };
}

/** "↑2 ↓3" as words, for the chip's label and the dialog. */
export function syncWords(s: GitSyncInfo | undefined): string {
    if (!s?.upstream) return s && !s.detached ? "No upstream" : "";
    if (s.gone) return `${s.upstream} is gone`;
    if (!s.ahead && !s.behind) return `Up to date with ${s.upstream}`;
    return `${s.upstream}: ${[s.ahead ? `${s.ahead} ahead` : "", s.behind ? `${s.behind} behind` : ""].filter(Boolean).join(", ")}`;
}

function Counts(p: { sync?: GitSyncInfo }) {
    return (
        <>
            <Show when={p.sync?.ahead}>{(n) => <span class="main-branch-n"><ArrowUp size={11} />{n()}</span>}</Show>
            <Show when={p.sync?.behind}>{(n) => <span class="main-branch-n"><ArrowDown size={11} />{n()}</span>}</Show>
        </>
    );
}

/**
 * The title bar's branch: a button that opens the branch dialog, with the upstream counts beside the name. `worktree`:
 * the session's work is in another worktree (whereWorks), named instead; the dialog is still the session's folder's.
 */
export function BranchChip(p: { handle: SessionHandle; branch?: string; worktree?: WorkingIn }) {
    const st = () => p.handle.view.state;
    // Read when a turn ends (it may have committed), on coming back to the window, and after a Git action here: what
    // moves the counts. Not as a turn starts or as its edits land: uncommitted changes don't move them, and each read
    // is a git process on the server.
    // A signal, not a resource: the title bar's Suspense (for this chunk) would show the plain branch at each read.
    const [sync, setSync] = createSignal<GitSyncInfo>();
    let asked = 0;
    createEffect(on(
        // Not while it names another worktree: the counts aren't shown then.
        () => sessionReadReady(p.handle) && !p.worktree && { cwd: st().cwd, id: p.handle.id, branch: p.branch ?? "", busy: st().busy, outside: changedOutside(), moved: moved() },
        (k, was) => {
            if (!k) return;
            if (syncReadSkipped(k, was || undefined)) return;
            const mine = ++asked;
            void rpc.call("git.sync", { cwd: k.cwd, sessionId: k.id }).then((r) => mine === asked && setSync(r), () => mine === asked && setSync(undefined));
        },
    ));
    const words = () => syncWords(sync());
    const open = () => setGitDialog({ kind: "branch", cwd: st().cwd, sessionId: p.handle.id });
    return (
        <Show
            when={p.worktree}
            fallback={
                <button
                    class="main-branch"
                    title={withShortcut(`${p.branch}${words() ? ` · ${words()}` : ""}. Switch branch`, "app:switchBranch")}
                    aria-label={`Branch ${p.branch}${words() ? `, ${words()}` : ""}. Switch branch`}
                    onClick={open}
                >
                    <GitBranch size={12} />
                    <span class="mono">{p.branch}</span>
                    <Counts sync={sync()} />
                </button>
            }
        >
            {(w) => (
                <button class="main-branch" title={withShortcut(`${workingBranch(w())}, in the worktree ${tildify(w().path, app.hello?.homeDir)}. Branches`, "app:switchBranch")} aria-label={`Branch ${workingBranch(w())}, in another worktree. Branches`} onClick={open}>
                    <FolderGit2 size={12} />
                    <span class="mono">{workingBranch(w())}</span>
                </button>
            )}
        </Show>
    );
}

/** A dialog for the folder of the session in front, or Home's. */
function openFor(kind: "branch" | "pr") {
    const h = handleFor(app.activeId);
    const cwd = h?.view.state.cwd ?? app.homeCwd;
    if (cwd) setGitDialog({ kind, cwd, ...(h ? { sessionId: h.id } : {}) });
    else toast("Choose a project folder first", "warn");
}
export const openBranches = () => openFor("branch");
export const openPullRequests = () => openFor("pr");

/** The dialogs opened from the branch chip, the palette and the keyboard (mounted by App while one is asked for). */
export function GitDialogs() {
    return (
        <Show when={gitDialog()} keyed>
            {(r) => (r.kind === "pr" ? <PrDialog cwd={r.cwd} sessionId={r.sessionId} query={r.query} start={r.start} /> : <BranchDialog cwd={r.cwd} sessionId={r.sessionId} query={r.query} />)}
        </Show>
    );
}

/**
 * `label`: a branch's name (in the code font); `verb`, before it in the text's own: "Create branch". `action`: what
 * Enter or a click does, named at the row's end, when it isn't switching to it (a branch another worktree has).
 */
type Row = { key: string; label: string; verb?: string; desc?: string; end?: string; action?: string; title?: string; icon: "local" | "remote" | "current" | "create" | "worktree" | "pr"; run: () => void; disabled?: boolean };

/** The number of the pull request `s` names (#123, 123, or its github.com URL); src/git/pr.ts checks it again. */
export function prRef(s: string): number | undefined {
    const m = /^#(\d{1,9})$/.exec(s.trim()) ?? /^(?:https?:\/\/)?(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d{1,9})(?:[/?#].*)?$/i.exec(s.trim());
    return m ? Number(m[1]) : undefined;
}

/** The same, a bare number too: what the pull request dialog takes. */
export const prNumber = (s: string) => prRef(s) ?? (/^\d{1,9}$/.test(s.trim()) ? Number(s.trim()) : undefined);

function BranchDialog(p: { cwd: string; sessionId?: string; query?: string }) {
    const [q, setQ] = createSignal(p.query ?? "");
    const [sel, setSel] = createSignal(0);
    const [busy, setBusy] = createSignal<"fetch" | "pull" | "switch" | undefined>();
    /** What the last action said: its outcome, or git's reason it couldn't. */
    const [note, setNote] = createSignal<{ text: string; level: "info" | "warn" | "error" }>();
    const where = { cwd: p.cwd, ...(p.sessionId ? { sessionId: p.sessionId } : {}) };
    // The folder's machine: another machine's session, or Home on one, is asked there.
    const at = folderAt(p.sessionId);
    const rpc = at.link;
    const [sync, { mutate: setSync, refetch: refetchSync }] = createResource(() => connFor(p.sessionId) === "open" && moved() + 1, () => rpc.call("git.sync", where).catch(() => undefined));
    /** The session's branch's pull request, to open from here (read at most once a minute, as the Changes pane's). */
    const [prOf] = createResource(
        () => connFor(p.sessionId) === "open" && p.sessionId,
        (id) => rpc.call("session.gitPrState", { id }).then((r) => r.pr, () => undefined),
    );
    const [list, { refetch }] = createResource(
        () => connFor(p.sessionId) === "open",
        (): Promise<GitBranchList & { error?: string }> => rpc.call("git.branches", where).catch((e: unknown) => ({ local: [], remote: [], error: e instanceof Error ? e.message : String(e) })),
    );
    let input: HTMLInputElement | undefined;
    let listEl: HTMLDivElement | undefined;
    const close = () => !busy() && setGitDialog(undefined);
    /**
     * Why `what` ("Can't pull") didn't happen: git's reason after it, so a blocked switch doesn't read as a blocked pull.
     * A reason that already says what failed ("Couldn't fetch origin. …") is shown as it is, not after a second one.
     */
    const failed = (what: string, e: unknown) => {
        const why = e instanceof Error ? e.message : String(e);
        if (/^(Can't|Couldn't|Cannot) /.test(why)) return void setNote({ text: why, level: "error" });
        setNote({ text: `${what}: ${/^[A-Z]([a-z]|\s)/.test(why) ? why[0]!.toLowerCase() + why.slice(1) : why}`, level: "error" });
    };

    const act = async <T,>(kind: "fetch" | "pull" | "switch", what: string, work: () => Promise<T>, done: (r: T) => void) => {
        if (busy()) return;
        setBusy(kind);
        setNote(undefined);
        try {
            done(await work());
            afterGit();
        } catch (e) {
            failed(what, e);
            // A refused pull has fetched first: the counts here and in the title bar, and the branches it brought, are
            // read again.
            if (kind === "pull") {
                setMoved((n) => n + 1);
                void refetch();
            }
        } finally {
            setBusy(undefined);
            input?.focus();
        }
    };
    const fetchNow = () =>
        act("fetch", "Can't fetch", () => rpc.call("git.fetch", where), (r) => {
            setSync(r);
            void refetch();
            setNote({ text: `Fetched ${r.remote}.`, level: "info" });
        });
    const pull = () =>
        act("pull", "Can't pull", () => rpc.call("git.pull", where), (r) => {
            void refetch();
            void refetchSync();
            if (r.result === "pulled") setNote({ text: `Pulled ${plural(r.pulled ?? r.behind, "commit")} from ${r.upstream}.`, level: "info" });
            // Up to date: the line above says so. Ahead, it says only that: nothing came down.
            else if (r.result === "current") setNote(r.ahead ? { text: "Nothing to pull.", level: "info" } : undefined);
            else setNote({ text: `Diverged from ${r.upstream}: merge or rebase in a terminal.`, level: "warn" });
        });
    const switchTo = (branch: string, remote?: boolean) =>
        act("switch", `Can't switch to ${branch}`, () => rpc.call("git.switch", { ...where, branch, ...(remote ? { remote } : {}) }), (r) => {
            setGitDialog(undefined);
            toast(r.created ? `Switched to new branch ${r.branch}` : `Switched to ${r.branch}`, "success");
        });
    const create = (name: string) =>
        act("switch", `Can't create ${name.length > 60 ? `${name.slice(0, 57)}…` : name}`, () => rpc.call("git.createBranch", { ...where, name }), (r) => {
            setGitDialog(undefined);
            toast(`Created ${r.branch}`, "success");
        });

    // The folder's machine, to find its sessions among the window's: none is this computer.
    const onMachine = p.sessionId ? machineOf(p.sessionId) : at.there?.on || undefined;
    /** The latest session in the worktree at `path`, on the folder's machine. */
    const sessionIn = (path: string) =>
        app.sessions.filter((s) => !s.archived && (s.machine ?? "") === (onMachine ?? "") && (s.cwd === path || s.cwd.startsWith(`${path}/`))).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    /** Home in that worktree, for a new session there: as Home's worktree picker opens one. */
    const newSessionIn = async (path: string) => {
        setGitDialog(undefined);
        if (p.sessionId) newSession(path, machineFor(p.sessionId));
        else await openProject(path, true);
        // Picked to work in: the next chat goes there as it is, not to a worktree of its own made from it.
        if (app.homeCwd === path && app.activeId === undefined) setHomeDirect(homeKey(path, homeOn()));
    };

    const rows = createMemo<Row[]>(() => {
        const l = list();
        if (!l) return [];
        const query = q().trim().toLowerCase();
        const match = (b: GitBranchEntry) => !query || b.name.toLowerCase().includes(query);
        const when = (b: GitBranchEntry) => (b.at ? ago(b.at) : undefined);
        const out: Row[] = [];
        const pr = prRef(q());
        const mine = !query ? prOf() : undefined;
        if (mine) out.push({ key: "openpr", label: `Pull request #${mine.number}`, desc: mine.title, action: "Open", icon: "pr", run: () => void (setGitDialog(undefined), openExternal(mine.url)) });
        // Nothing typed: a new branch named from the session's title.
        if (!query && l.suggested) out.push({ key: "suggest", verb: "Create branch", label: l.suggested, desc: `From ${l.current ?? "HEAD"}`, icon: "create", run: () => void create(l.suggested!) });
        if (pr) out.push({ key: "pr", label: `Work on pull request #${pr}`, desc: "In a new worktree", icon: "pr", run: () => setGitDialog({ kind: "pr", cwd: p.cwd, sessionId: p.sessionId, query: q().trim(), start: true }) });
        // Git can't switch to a branch another worktree has: those go to that worktree, after the ones it can switch to.
        const elsewhere: Row[] = [];
        for (const b of l.local.filter(match)) {
            const current = b.name === l.current;
            const wt = b.worktree && !b.worktreeGone ? b.worktree : undefined;
            if (wt) {
                const there = sessionIn(wt);
                const folder = tildify(wt, app.hello?.homeDir);
                // Where the header says the session's work is.
                const ours = p.sessionId ? handleFor(p.sessionId)?.view.state : undefined;
                const tag = ours?.workedIn?.path === wt ? "This session's changes · " : ours?.workingIn?.path === wt ? "Agent works here · " : "";
                elsewhere.push({
                    key: `w:${b.name}`,
                    label: b.name,
                    desc: tag + folder,
                    action: there ? "Open its session" : "New session there",
                    title: there ? `Open “${there.title}”, in ${folder}` : `New session in ${folder}`,
                    icon: "worktree",
                    run: () => (there ? void (setGitDialog(undefined), activate(there.id)) : void newSessionIn(wt)),
                });
                continue;
            }
            out.push({
                key: `l:${b.name}`,
                label: b.name,
                // Its worktree's folder was deleted: switching removes that worktree first (git.switch).
                desc: current ? "Current branch" : b.worktree ? `Folder missing · ${tildify(b.worktree, app.hello?.homeDir)}` : b.upstream,
                end: when(b),
                icon: current ? "current" : "local",
                disabled: current,
                run: () => void switchTo(b.name),
            });
        }
        out.push(...elsewhere);
        // A remote branch whose local one is listed is the same choice, once.
        const tracked = new Set(l.local.map((b) => b.upstream).filter(Boolean));
        for (const b of l.remote.filter((b) => match(b) && !tracked.has(b.name))) out.push({ key: `r:${b.name}`, label: b.name, end: when(b), icon: "remote", run: () => void switchTo(b.name, true) });
        const name = q().trim();
        if (name && !pr && !l.local.some((b) => b.name === name)) out.push({ key: "create", verb: "Create branch", label: name, desc: `From ${l.current ?? "HEAD"}`, icon: "create", run: () => void create(name) });
        return out;
    });
    // What went wrong goes as a new query is typed: it was about the last action, not what's listed now.
    createEffect(on(q, () => note()?.level === "error" && setNote(undefined), { defer: true }));
    // On the first row that can be picked (not the current branch), for each new query. The same list read again (a
    // session there started or finished) keeps the row that was on, so Enter still does what it showed.
    let lastQ = q();
    createEffect(on(rows, (r, before) => {
        const key = before && q() === lastQ ? before[sel()]?.key : undefined;
        lastQ = q();
        const kept = key === undefined ? -1 : r.findIndex((x) => x.key === key && !x.disabled);
        // Nothing typed: none, so a stray Enter does nothing (each row there acts: opens a page, makes a branch, or
        // switches, which changes the files). The arrows pick one. Typed: the first that matches.
        setSel(kept >= 0 ? kept : q().trim() ? r.findIndex((x) => !x.disabled) : -1);
    }));
    const runAt = (i: number) => {
        const r = rows()[i];
        if (r && !r.disabled) r.run();
    };
    const onKey = (e: KeyboardEvent) => {
        const n = rows().length;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (!n) return;
            const step = e.key === "ArrowDown" ? 1 : -1;
            setSel((at) => {
                // Nothing picked yet: down from before the first row, up from after the last.
                const s = at < 0 ? (step > 0 ? -1 : n) : at;
                for (let i = 1; i <= n; i++) if (!rows()[(s + step * i + n * i) % n]!.disabled) return (s + step * i + n * i) % n;
                return at;
            });
            requestAnimationFrame(() => listEl?.querySelector(".pal-row[data-active]")?.scrollIntoView({ block: "nearest" }));
        } else if (e.key === "Enter") {
            e.preventDefault();
            runAt(sel());
        }
    };
    const group = (r: Row) => (r.icon === "remote" ? "Remote branches" : r.icon === "create" ? "New branch" : r.icon === "pr" ? "Pull request" : r.icon === "worktree" ? "Checked out in other worktrees" : "Branches");
    return (
        <Dialog open onClose={close} bare top width={640} class="palette branch-dialog" labelledBy="branch-dialog-h">
            <h2 id="branch-dialog-h" class="sr-only">Switch branch</h2>
            <div class="pal-input">
                <Search size={15} class="pal-input-icon" />
                <input ref={input} autofocus value={q()} onInput={(e) => setQ(e.currentTarget.value)} onKeyDown={onKey} placeholder="Switch or create a branch" aria-label="Branch" spellcheck={false} autocomplete="off" disabled={busy() === "switch"} />
                <Show when={busy() === "switch"}><Spinner size={12} /></Show>
                <span class="kbd-group" aria-hidden="true"><kbd class="kbd">esc</kbd></span>
            </div>
            <div class="pal-list" ref={listEl} role="listbox" aria-label="Branches">
                <Show when={!list.loading || list()} fallback={<div class="pal-empty">Loading branches…</div>}>
                    <Show when={!list()?.error} fallback={<div class="pal-empty">{list()?.error}</div>}>
                        <For each={rows()} fallback={<div class="pal-empty">No branch matches.</div>}>
                            {(r, i) => (
                                <div class="pal-group">
                                    <Show when={i() === 0 || group(rows()[i() - 1]!) !== group(r)}>
                                        <div class="pal-head">{group(r)}</div>
                                    </Show>
                                    <button class="pal-row" role="option" aria-selected={sel() === i()} data-active={sel() === i() || undefined} aria-disabled={r.disabled || undefined} title={r.title} disabled={r.disabled || Boolean(busy())} onMouseMove={() => setSel(i())} onClick={() => runAt(i())}>
                                        <Show when={r.verb} fallback={<span class={r.icon === "pr" ? "pal-label" : "pal-label mono"}>{r.label}</span>}>
                                            <span class="pal-label">{r.verb} “<span class="mono">{r.label}</span>”</span>
                                        </Show>
                                        <Show when={[r.desc, r.action ?? r.end].filter(Boolean).join(" · ")}>{(m) => <span class="pal-meta">{m()}</span>}</Show>
                                    </button>
                                </div>
                            )}
                        </For>
                    </Show>
                </Show>
            </div>
            <Show when={note()}>{(n) => <div class="pal-foot" data-tone={n().level === "info" ? undefined : n().level} role={n().level === "info" ? "status" : "alert"}><span class="pal-foot-text">{n().text}</span></div>}</Show>
            <div class="pal-foot">
                <GitBranch size={12} />
                <span class="pal-foot-text truncate">
                    <b>{sync()?.branch ?? (sync()?.detached ? "Detached HEAD" : list()?.current ?? "")}</b>
                    <Show when={syncWords(sync())}>{(w) => <> · {w()}</>}</Show>
                </span>
                <button class="btn btn-sm" disabled={Boolean(busy())} onClick={() => void fetchNow()}>
                    <CloudDownload size={13} /> {busy() === "fetch" ? "Fetching…" : "Fetch"}
                </button>
                <button class="btn btn-sm" disabled={Boolean(busy()) || !sync()?.upstream || sync()?.gone} onClick={() => void pull()} title={sync()?.upstream ? `Fast-forward to ${sync()!.upstream}` : "No upstream"}>
                    <ArrowDown size={13} /> {busy() === "pull" ? "Pulling…" : "Pull"}
                </button>
            </div>
        </Dialog>
    );
}

/** The project a dialog opened from session `id` is in, as its row is listed (projectOf); none: `cwd`, Home's. */
export const projectAt = (id: string | undefined, cwd: string) => id === undefined ? cwd : (rowOf(id)?.run?.cwd ?? homeFolderOf(id, cwd));
/** A new session in the pull request's worktree, listed under `project`. `text`: what its message box starts with (default: which pull request it is). */
export async function openPrSession(made: GitPrWorktree, at: HomeAt, project: string, text?: string): Promise<void> {
    try {
        const h = await createSession(made.path, at, undefined, project);
        setApp("activeId", h.id);
        h.addDraft({ text: text ?? `Pull request #${made.pr.number}: ${made.pr.title}\n${made.pr.url}\n\n` });
        requestComposerFocus();
    } catch (e) {
        // The worktree has project configuration of its own: trusted first, then the session.
        if (e instanceof RpcError && e.code === "needs_trust") return requestTrust(made.path, () => void openPrSession(made, at, project, text), undefined, undefined, at.there?.link ?? rpc, at.there?.on);
        throw e;
    }
}

type PrRow = { key: string; label: string; desc?: string; end?: string; ref: string };

/** Work on a pull request: one of the open ones, or any by number or URL, checked out in a worktree with a new session there. */
function PrDialog(p: { cwd: string; sessionId?: string; query?: string; start?: boolean }) {
    const [q, setQ] = createSignal(p.query ?? "");
    const [sel, setSel] = createSignal(0);
    const [busy, setBusy] = createSignal<string>();
    const [failure, setFailure] = createSignal<{ text: string; code?: string; folder?: string; ref?: string }>();
    const where = { cwd: p.cwd, ...(p.sessionId ? { sessionId: p.sessionId } : {}) };
    // The folder's machine: the worktree and its session are made there.
    const at = folderAt(p.sessionId);
    const rpc = at.link;
    const [list, { refetch }] = createResource(
        () => connFor(p.sessionId) === "open",
        (): Promise<GitPrListInfo | undefined> =>
            rpc.call("git.pullRequests", where).catch((e: unknown) => {
                setFailure({ text: e instanceof Error ? e.message : String(e), code: e instanceof RpcError ? e.code : undefined });
                return undefined;
            }),
    );
    let input: HTMLInputElement | undefined;
    let listEl: HTMLDivElement | undefined;
    const close = () => !busy() && setGitDialog(undefined);
    // The session the sign-in card goes to: the one this was opened from, or the one in front.
    const signInSession = () => p.sessionId ?? app.activeId;

    const start = async (ref: string, trust?: string) => {
        if (busy()) return;
        setBusy(ref);
        setFailure(undefined);
        try {
            if (trust) await rpc.call("projects.trust", { path: trust, trust: true });
            const made = await rpc.call("git.prWorktree", { ...where, pr: ref });
            setGitDialog(undefined);
            toast(made.reused ? `Opened #${made.pr.number} in ${made.branch}` : `Checked out #${made.pr.number} on ${made.branch}`, "success");
            afterGit();
            await openPrSession(made, at, projectAt(p.sessionId, p.cwd));
        } catch (e) {
            setFailure({ text: e instanceof Error ? e.message : String(e), code: e instanceof RpcError ? e.code : undefined, folder: e instanceof RpcError ? e.folder : undefined, ref });
        } finally {
            setBusy(undefined);
            // Disabled while it worked, the field lost the keyboard: back to it, to type another (closed, it's gone).
            if (input?.isConnected) input.focus();
        }
    };
    if (p.start && p.query) void start(p.query.trim());
    /** A new query: what checking out the last one said is about that one, so it goes (the list's own failure stays). */
    const edit = (value: string) => {
        setQ(value);
        if (failure()?.ref !== undefined) setFailure(undefined);
    };
    // The session's own sign-in card takes it from here: this closes to let it show, and opens again once signed in.
    const signIn = async () => {
        const id = signInSession();
        if (!id) return;
        setGitDialog(undefined);
        try {
            if ((await rpc.call("session.askSignIn", { id, target: "gh" })) === "signed-in") setGitDialog({ kind: "pr", cwd: p.cwd, sessionId: p.sessionId, query: q() });
        } catch (e) {
            toast(e instanceof Error ? e.message : String(e), "error");
        }
    };

    const rows = createMemo<PrRow[]>(() => {
        const query = q().trim();
        const n = prNumber(query);
        const words = query.toLowerCase();
        const out: PrRow[] = (list()?.prs ?? [])
            .filter((pr) => !words || pr.number === n || `#${pr.number} ${pr.title} ${pr.branch} ${pr.author}`.toLowerCase().includes(words))
            .map((pr) => ({
                key: String(pr.number),
                label: `#${pr.number} ${pr.title}`,
                desc: [pr.author, pr.branch, pr.draft ? "Draft" : "", pr.fork ? "From a fork" : ""].filter(Boolean).join(" · "),
                end: pr.updatedAt ? ago(pr.updatedAt) : undefined,
                ref: `#${pr.number}`,
            }));
        if (n !== undefined && !out.some((r) => r.key === String(n))) out.unshift({ key: `n${n}`, label: `Pull request #${n}`, ref: query });
        return out;
    });
    createEffect(on(rows, () => setSel(0)));
    const onKey = (e: KeyboardEvent) => {
        const n = rows().length;
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (!n) return;
            setSel((s) => (s + (e.key === "ArrowDown" ? 1 : -1) + n) % n);
            requestAnimationFrame(() => listEl?.querySelector(".pal-row[data-active]")?.scrollIntoView({ block: "nearest" }));
        } else if (e.key === "Enter") {
            e.preventDefault();
            const r = rows()[sel()];
            if (r) void start(r.ref);
        }
    };

    return (
        <Dialog open onClose={close} bare top width={640} class="palette branch-dialog" labelledBy="pr-dialog-h">
            <h2 id="pr-dialog-h" class="sr-only">Work on a pull request</h2>
            <div class="pal-input">
                <GitPullRequest size={15} class="pal-input-icon" />
                <input ref={input} autofocus value={q()} onInput={(e) => edit(e.currentTarget.value)} onKeyDown={onKey} placeholder="Pull request number, URL or title" aria-label="Pull request" spellcheck={false} autocomplete="off" disabled={Boolean(busy())} />
                <Show when={busy()}><Spinner size={12} /></Show>
                <span class="kbd-group" aria-hidden="true"><kbd class="kbd">esc</kbd></span>
            </div>
            <div class="pal-list" ref={listEl} role="listbox" aria-label="Pull requests">
                <Show when={!list.loading || list()} fallback={<div class="pal-empty">Loading pull requests…</div>}>
                    <For each={rows()} fallback={<Show when={list()}><div class="pal-empty">{q().trim() ? "No match. Enter a number or URL." : "No open pull requests."}</div></Show>}>
                        {(r, i) => (
                            <div class="pal-group">
                                <Show when={i() === 0 && list()}>{(l) => <div class="pal-head">Open pull requests in {l().repo}</div>}</Show>
                                <button class="pal-row" role="option" aria-selected={sel() === i()} data-active={sel() === i() || undefined} disabled={Boolean(busy())} onMouseMove={() => setSel(i())} onClick={() => void start(r.ref)}>
                                    <span class="pal-label">{r.label}</span>
                                    <Show when={[r.desc, r.end].filter(Boolean).join(" · ")}>{(m) => <span class="pal-meta">{m()}</span>}</Show>
                                </button>
                            </div>
                        )}
                    </For>
                </Show>
            </div>
            <Show when={busy() && busy() !== "sign-in"}>
                <div class="pal-foot" role="status"><Spinner size={12} /><span class="pal-foot-text">Checking out {prNumber(busy()!) ? `#${prNumber(busy()!)}` : "the pull request"}…</span></div>
            </Show>
            <Show when={failure()}>
                {(f) => (
                    <div class="pal-foot" data-tone="error" role="alert">
                        <span class="pal-foot-text">{f().text}<Show when={f().code === "sign_in" && !signInSession()}> Run <code>gh auth login</code> in a terminal.</Show></span>
                        <Show when={f().code === "sign_in" && signInSession()}>
                            <button class="btn btn-sm" disabled={Boolean(busy())} onClick={() => void signIn()}>Sign in to GitHub</button>
                        </Show>
                        <Show when={f().code === "needs_trust" && f().folder && f().ref}>
                            <button class="btn btn-sm" disabled={Boolean(busy())} onClick={() => void start(f().ref!, f().folder)}>Trust and continue</button>
                        </Show>
                    </div>
                )}
            </Show>
        </Dialog>
    );
}
