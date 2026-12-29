// The session's branch in its title bar, with how far it is ahead of and behind its upstream (from what was last
// fetched: no network), and the branch dialog it opens: Fetch, Pull (fast-forward only), switch to a local or remote
// branch, or create one at HEAD. A chunk of its own: the title bar shows the plain branch until it's loaded.

import { createEffect, createMemo, createResource, createSignal, For, on, Show } from "solid-js";
import { prNumber, pullRequestRows, syncWords } from "../lib/branches";
import { branchSearch, createBranchActions, gitRevision } from "../state/git-branches";
import { syncReadSkipped } from "../lib/branch-sync";
import { ArrowDown, ArrowUp, CloudDownload, FolderGit2, GitBranch, GitPullRequest, Search } from "lucide-solid";
import type { GitBranchList, GitSyncInfo, WorkingIn } from "@shared/protocol";
import { workingBranch } from "../lib/working-in";
import type { SessionHandle } from "../state/app";
import { app, connFor, handleFor, rpc, toast } from "../state/app";
import { changedOutside, sessionReadReady } from "../state/changes";
import { withShortcut } from "../state/keybindings";
import { gitDialog, setGitDialog } from "../state/ui";
import { ago, tildify } from "../lib/format";
import { openExternal } from "../lib/platform";
import { Dialog } from "./ui/Dialog";
import { Spinner } from "./ui/bits";
import "../styles/palette-dialogs.css";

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
        () => sessionReadReady(p.handle) && !p.worktree && { cwd: st().cwd, id: p.handle.id, branch: p.branch ?? "", busy: st().busy, outside: changedOutside(), moved: gitRevision() },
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

function BranchDialog(p: { cwd: string; sessionId?: string; query?: string }) {
    const [q, setQ] = createSignal(p.query ?? "");
    const [sel, setSel] = createSignal(0);
    const where = { cwd: p.cwd, ...(p.sessionId ? { sessionId: p.sessionId } : {}) };
    let input: HTMLInputElement | undefined;
    let listEl: HTMLDivElement | undefined;
    const form = createBranchActions(where, { list: () => void refetch(), focus: () => input?.focus() });
    const online = () => connFor(p.sessionId) === "open";
    const [sync] = createResource(() => online() && gitRevision() + 1, form.readSync);
    /** The session's branch's pull request, to open from here (read at most once a minute, as the Changes pane's). */
    const [prOf] = createResource(() => online() && p.sessionId, form.readMine);
    const [list, { refetch }] = createResource(online,
        (): Promise<GitBranchList & { error?: string }> => form.readBranches().catch((e: unknown) => ({ local: [], remote: [], error: e instanceof Error ? e.message : String(e) })),
    );
    const { busy, note, fetchNow, pull, switchTo, create } = form;
    const close = () => !busy() && setGitDialog(undefined);

    const search = branchSearch(list, p.sessionId, form.at);
    const rows = createMemo<Row[]>(() => {
        const matches = search(q());
        if (!matches) return [];
        const { query, suggested, pr, from, create: name } = matches;
        const out: Row[] = [];
        const mine = !query ? prOf() : undefined;
        if (mine) out.push({ key: "openpr", label: `Pull request #${mine.number}`, desc: mine.title, action: "Open", icon: "pr", run: () => void (setGitDialog(undefined), openExternal(mine.url)) });
        if (suggested) out.push({ key: "suggest", verb: "Create branch", label: suggested, desc: from, icon: "create", run: () => void create(suggested) });
        if (pr !== undefined) out.push({ key: "pr", label: `Work on pull request #${pr}`, desc: "In a new worktree", icon: "pr", run: () => setGitDialog({ kind: "pr", cwd: p.cwd, sessionId: p.sessionId, query, start: true }) });
        for (const row of matches.rows) {
            const b = row.branch;
            if (row.kind === "worktree") {
                const { path: wt, session: there } = row;
                const folder = tildify(wt, app.hello?.homeDir);
                // Where the header says the session's work is.
                const ours = p.sessionId ? handleFor(p.sessionId)?.view.state : undefined;
                const tag = ours?.workedIn?.path === wt ? "This session's changes · " : ours?.workingIn?.path === wt ? "Agent works here · " : "";
                out.push({
                    key: `w:${b.name}`,
                    label: b.name,
                    desc: tag + folder,
                    action: there ? "Open its session" : "New session there",
                    title: there ? `Open “${there.title}”, in ${folder}` : `New session in ${folder}`,
                    icon: "worktree",
                    run: () => void form.worktree(wt, there?.id),
                });
                continue;
            }
            const current = row.kind === "current", remote = row.kind === "remote";
            out.push({
                key: `${remote ? "r" : "l"}:${b.name}`,
                label: b.name,
                desc: current ? "Current branch" : remote ? undefined : b.worktree ? `Folder missing · ${tildify(b.worktree, app.hello?.homeDir)}` : b.upstream,
                end: b.at ? ago(b.at) : undefined,
                icon: row.kind,
                disabled: current,
                run: () => void switchTo(b.name, remote),
            });
        }
        if (name) out.push({ key: "create", verb: "Create branch", label: name, desc: from, icon: "create", run: () => void create(name) });
        return out;
    });
    // What went wrong goes as a new query is typed: it was about the last action, not what's listed now.
    createEffect(on(q, form.edit, { defer: true }));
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
        if (r && !r.disabled && !busy() && form.current()) r.run();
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
            <Show when={note()}>{(n) => (
                <div class="pal-foot" data-tone={n().level === "info" ? undefined : n().level} role={n().level === "info" ? "status" : "alert"}>
                    <span class="pal-foot-text">{n().text}</span>
                    <Show when={n().trust} keyed>{(shown) => (
                        <button class="btn btn-sm" disabled={!!busy()} onClick={() => void form.trust(shown)}>Trust and continue</button>
                    )}</Show>
                </div>
            )}</Show>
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

/** Work on a pull request: one of the open ones, or any by number or URL, checked out in a worktree with a new session there. */
function PrDialog(p: { cwd: string; sessionId?: string; query?: string; start?: boolean }) {
    const [q, setQ] = createSignal(p.query ?? "");
    const [sel, setSel] = createSignal(0);
    const where = { cwd: p.cwd, ...(p.sessionId ? { sessionId: p.sessionId } : {}) };
    let input: HTMLInputElement | undefined;
    let listEl: HTMLDivElement | undefined;
    const form = createBranchActions(where, { focus: () => input?.focus() });
    const { busy, start } = form;
    const [list] = createResource(() => connFor(p.sessionId) === "open", form.readPrs);
    const failure = () => form.note() ?? list()?.error;
    const close = () => !busy() && setGitDialog(undefined);

    if (p.start && p.query) void start(p.query.trim());
    /** A new query: what checking out the last one said is about that one, so it goes (the list's own failure stays). */
    const edit = (value: string) => {
        setQ(value);
        form.edit();
    };
    const signIn = () => form.signIn(failure(), () => {
        setGitDialog({ kind: "pr", cwd: p.cwd, sessionId: p.sessionId, query: q() });
    });

    const rows = createMemo(() => pullRequestRows(list()?.data, q()));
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
                    <For each={rows()} fallback={<Show when={list()?.data}><div class="pal-empty">{q().trim() ? "No match. Enter a number or URL." : "No open pull requests."}</div></Show>}>
                        {(r, i) => (
                            <div class="pal-group">
                                <Show when={i() === 0 && !r.unlisted && list()?.data}>{(l) => <div class="pal-head">Open pull requests in {l().repo}</div>}</Show>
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
                        <span class="pal-foot-text">{f().text}<Show when={f().signIn && !form.signInSession}> Run <code>gh auth login</code> in a terminal.</Show></span>
                        <Show when={f().signIn && form.signInSession}>
                            <button class="btn btn-sm" disabled={Boolean(busy())} onClick={() => void signIn()}>Sign in to GitHub</button>
                        </Show>
                        <Show when={f().trust} keyed>{(shown) => (
                            <button class="btn btn-sm" disabled={!!busy()} onClick={() => void form.trust(shown)}>Trust and continue</button>
                        )}</Show>
                    </div>
                )}
            </Show>
        </Dialog>
    );
}
