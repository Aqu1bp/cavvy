// One pull request or issue: what it is, what was said of it, and what to do about it.
import { createEffect, createMemo, createSignal, on, onCleanup, onMount, Show, type JSX } from "solid-js";
import { ArrowRight, ExternalLink, GitPullRequestDraft, Link, MoreHorizontal, Pencil, Play } from "lucide-solid";
import type { GhIssue, GhIssueRow, GhPull, GhPullRow, GhThread } from "@shared/protocol";
import { copyText, openExternal } from "../../lib/platform";
import { readIn, type Job } from "../../lib/github";
import { plural } from "../../lib/format";
import { github, openGithub, setSettingsTab } from "../../state/ui";
import { act, doing, filesEntry, issueEntry, pullEntry, rowOf, startIssue, workOn, type Entry, type Place } from "../../state/github";
import { Counts } from "../blocks/DiffView";
import { Dialog } from "../ui/Dialog";
import { Segmented, Spinner } from "../ui/bits";
import { Avatar, Caret, CheckRing, Drop, Item, IssueIcon, ISSUE_WORDS, PullIcon, PULL_WORDS, Repo, Trouble, Waiting, When } from "./bits";
import { Composer, Said, Timeline } from "./Talk";
import { Assignees, Closes, Labels, Reviewers, Stack } from "./Side";
import { MergeCard } from "./Merge";
import { Files, FinishReview } from "./Files";
import { Checks } from "./Checks";
import { Guide } from "./Guide";
import { Bar } from "./Bar";

/** Kept up to date while it's on screen: again when the window is come back to, and sooner while GitHub is working something out. */
function useLive(entry: () => Entry<any>, soon: () => number | undefined) {
    // Read a moment ago, as the pointer came to it: that's it.
    createEffect(on(entry, (e) => { if (Date.now() - e.at > 5000) void e.load(); }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** Its time came while the window was hidden. */
    let due = false;
    createEffect(() => {
        const e = entry();
        void e.at;
        due = false;
        const wait = e.loading ? undefined : soon();
        clearTimeout(timer);
        if (wait !== undefined) timer = setTimeout(() => { if (document.hidden) due = true; else void e.load(); }, wait);
    });
    const back = () => { if (!document.hidden && (due || Date.now() - entry().at > 15_000)) void entry().load(); };
    onMount(() => {
        window.addEventListener("focus", back);
        document.addEventListener("visibilitychange", back);
    });
    onCleanup(() => (clearTimeout(timer), window.removeEventListener("focus", back), document.removeEventListener("visibilitychange", back)));
}

/** Read again without success: what's shown is from before. */
const Old = (p: { of: Entry<any> }) => <Show when={p.of.error}>{(x) => <div class="note gh-old" data-tone="amber" role="status"><span class="note-body">{x().text}</span><button class="link-btn" onClick={() => void p.of.load()}>Try again</button></div>}</Show>;

type Tab = "talk" | "files" | "checks" | "guide";
/** To where a mention was followed from, else to the list. */
export const goBack = () => openGithub(github().from ?? { page: github().page });
const repoAt = (url: string | undefined) => /^https:\/\/github\.com\/([^/]+\/[^/]+)\//.exec(url ?? "")?.[1] ?? "";
export function Pull(p: { place: Place; number: number }) {
    const e = createMemo(() => pullEntry(p.place, p.number));
    const v = () => e().data;
    /** What's known of it so far: all of it, or its row in the list. */
    const top = () => v() ?? (github().url ? undefined : rowOf(p.place, "pr", p.number));
    // Its files are what's looked at next, and the slowest to come: read while the rest is.
    createEffect(on(() => top() && p.number, (n) => { if (n) { const f = filesEntry(p.place, n); if (!f.data && !f.error) void f.load(); } }));
    let tries = 0;
    createEffect(on(() => p.number, () => (tries = 0)));
    useLive(e, () => {
        const d = v();
        if (!d) return undefined;
        if (d.merge.status === "checking") return tries < 6 ? 1500 * 2 ** tries++ : undefined;
        tries = 0;
        return readIn(d, Date.now());
    });
    // A session's branch can be pushed to another repository than the project's: the same number there is another pull request.
    createEffect(() => {
        const url = github().url;
        if (url && (v() ? v()!.url.toLowerCase() !== url.toLowerCase() : e().error?.code === "not_found")) (setSettingsTab(undefined), void openExternal(url));
    });
    const tab = (): Tab => github().tab ?? "talk";
    const [at, setAt] = createSignal<string>();
    const setTab = (t: Tab) => openGithub({ ...github(), tab: t === "talk" ? undefined : t });
    const show = (t: GhThread) => (setAt(t.path), setTab("files"));
    createEffect(on(tab, (t) => { if (t !== "files") setAt(undefined); }));
    const [working, setWorking] = createSignal(false);
    const work = async (job: Job) => {
        setWorking(true);
        await workOn(p.place, v()!, job);
        setWorking(false);
    };
    const [editing, setEditing] = createSignal(false);
    return (
        <Repo.Provider value={() => repoAt(v()?.url)}>
            <Bar title={`#${p.number}`} back={goBack} middle={
                <Show when={top()}>{(d) => <Segmented label="Pull request" value={tab()} onChange={setTab} options={[
                    { value: "talk", label: "Overview" },
                    { value: "files", label: <>Files<span class="gh-tab-n">{d().files}</span></>, name: `Files, ${d().files}` },
                    { value: "checks", label: <>Checks<CheckRing counts={d().checks} size={13} /></>, name: "Checks" },
                    { value: "guide", label: "Guide" },
                ]} />}</Show>
            }>
                <Show when={v()}>{(d) => (
                    <>
                        <Show when={d().state === "open" || d().state === "draft"}><FinishReview place={p.place} pull={d()} /></Show>
                        <Show when={d().state === "open" || d().state === "draft"}><div class="gh-split">
                            <button class="btn btn-sm" disabled={working()} title="Open a session in its branch" aria-label="Work on this" onClick={() => void work("work")}><Show when={working()} fallback={<Play size={13} />}><Spinner size={12} /></Show><span class="gh-wide">Work on this</span></button>
                            <Drop label="What to work on" class="btn btn-sm gh-split-more" disabled={working()} trigger={<Caret />} width={230}>
                                {(close) => {
                                    const job = (j: Job, label: string, on: boolean) => <Item disabled={!on} onPick={() => (close(), void work(j))}>{label}</Item>;
                                    return <>{job("checks", "Fix failing checks", Boolean(d().checks?.failed))}{job("comments", "Address comments", d().threads.some((t) => !t.resolved))}{job("conflicts", "Resolve conflicts", d().merge.status === "conflicts")}</>;
                                }}
                            </Drop>
                        </div></Show>
                        <More of={d()} onEdit={() => setEditing(true)} place={p.place} />
                    </>
                )}</Show>
            </Bar>
            <Show when={!v() && e().error}>{(x) => <div class="gh-main"><Trouble place={p.place} error={x()} retry={() => void e().load()} /></div>}</Show>
            <Show when={v()}><Old of={e()} /></Show>
            <Show when={!v() && !e().error && (tab() !== "talk" || !top())}><div class="gh-main"><div class="gh-item"><Waiting rows={6} /></div></div></Show>
            {/* Its head from the list at once; the rest comes in under it. */}
            <Show when={tab() === "talk" && (v() || !e().error) && top()}>
                {(h) => (
                    <div class="gh-main">
                        <div class="gh-item">
                            <Hero of={h()} state={<span class="gh-pill" data-state={h().state}><PullIcon state={h().state} size={14} />{PULL_WORDS[h().state]}</span>}>
                                <span class="gh-branches mono"><span class="truncate" title={h().head}>{h().head}</span><ArrowRight size={12} /><span class="truncate" title={h().base}>{h().base}</span></span>
                                <button class="gh-hero-diff" title="See the files" onClick={() => setTab("files")}><DiffBar added={h().added} removed={h().removed} /><span class="stat"><Counts added={h().added} removed={h().removed} /></span></button>
                            </Hero>
                            <Show when={v()} fallback={<Waiting rows={6} />}>
                                {(d) => (
                                    <div class="gh-cols">
                                        <div class="gh-talk">
                                            <div class="gh-card"><Said place={p.place} number={d().number} description={{ canEdit: d().canEdit }} comment={{ id: d().id, author: d().author, body: d().body, at: d().createdAt, url: d().url }} /></div>
                                            <Timeline place={p.place} of={d()} onThread={show} />
                                            <Composer place={p.place} number={d().number} me={{ login: d().about.me }} extra={<EndPull place={p.place} pull={d()} />} />
                                        </div>
                                        <aside class="gh-side">
                                            <MergeCard place={p.place} pull={d()} onTab={setTab} onJob={(j) => void work(j)} />
                                            <Stack pull={d()} />
                                            <Reviewers place={p.place} pull={d()} />
                                            <Labels place={p.place} of={d()} />
                                            <Assignees place={p.place} of={d()} />
                                            <Closes pull={d()} />
                                        </aside>
                                    </div>
                                )}
                            </Show>
                        </div>
                    </div>
                )}
            </Show>
            <Show when={v()}>
                {(d) => (
                    <>
                        <Show when={tab() === "files"}><Files place={p.place} pull={d()} at={at()} /></Show>
                        <Show when={tab() === "checks"}><div class="gh-main"><Checks place={p.place} pull={d()} onJob={(j) => void work(j)} /></div></Show>
                        <Show when={tab() === "guide"}><Guide place={p.place} pull={d()} /></Show>
                        <Show when={editing()}><EditDialog place={p.place} of={d()} base={d().base} onClose={() => setEditing(false)} /></Show>
                    </>
                )}
            </Show>
        </Repo.Provider>
    );
}

/** How much was added against removed, in five blocks. */
function DiffBar(p: { added: number; removed: number }) {
    const add = () => (p.added + p.removed ? Math.round((p.added / (p.added + p.removed)) * 5) : 0);
    return <span class="gh-diffbar" aria-hidden="true">{[0, 1, 2, 3, 4].map((i) => <i data-t={!(p.added + p.removed) ? undefined : i < add() ? "add" : "del"} />)}</span>;
}
function Hero(p: { of: GhPullRow | GhIssueRow; state: JSX.Element; children?: JSX.Element }) {
    return (
        <header class="gh-hero">
            <h1 class="selectable">{p.of.title}</h1>
            <div class="gh-hero-sub">{p.state}<span class="gh-hero-who"><Avatar who={p.of.author} size={18} />{p.of.author.login}</span>{p.children}<span class="gh-dim">Updated <When at={p.of.updatedAt} /></span></div>
        </header>
    );
}
function EndPull(p: { place: Place; pull: GhPull }) {
    const live = () => p.pull.state === "open" || p.pull.state === "draft";
    return <Show when={p.pull.state !== "merged" && (p.pull.mine || p.pull.about.canWrite)}><button type="button" class="btn btn-sm btn-ghost" onClick={() => doing(act(p.place, p.pull.number, { do: "state", open: !live() }))}>{live() ? "Close pull request" : "Reopen"}</button></Show>;
}
function More(p: { place: Place; of: GhPull | GhIssue; onEdit: () => void }) {
    const pull = () => ("headOid" in p.of ? p.of : undefined);
    return (
        <Drop label="More" class="icon-btn" trigger={<MoreHorizontal size={16} />} width={220}>
            {(close) => (
                <>
                    <Item icon={<ExternalLink size={14} />} onPick={() => (close(), void openExternal(p.of.url))}>Open on GitHub</Item>
                    <Item icon={<Link size={14} />} onPick={() => (close(), void copyText(p.of.url))}>Copy link</Item>
                    <Show when={p.of.canEdit}><Item icon={<Pencil size={14} />} onPick={() => (close(), p.onEdit())}>{pull() ? "Edit title and base…" : "Edit title…"}</Item></Show>
                    <Show when={pull() && (pull()!.state === "open") && (pull()!.mine || pull()!.about.canWrite)}><Item icon={<GitPullRequestDraft size={14} />} onPick={() => (close(), doing(act(p.place, p.of.number, { do: "ready", ready: false })))}>Turn into a draft</Item></Show>
                </>
            )}
        </Drop>
    );
}
function EditDialog(p: { place: Place; of: GhPull | GhIssue; base?: string; issue?: boolean; onClose: () => void }) {
    // As it was when this opened: only what's changed here is sent, whatever it became meanwhile.
    const was = { title: p.of.title, base: p.base, repo: p.of.about.repo };
    const [title, setTitle] = createSignal(was.title);
    const [base, setBase] = createSignal(was.base ?? "");
    const [busy, setBusy] = createSignal(false);
    const changed = () => title().trim() && (title().trim() !== was.title || (was.base !== undefined && base().trim() && base().trim() !== was.base));
    const save = async () => {
        setBusy(true);
        const t = title().trim();
        const b = base().trim();
        await act(p.place, p.of.number, { do: "edit", ...(t !== was.title ? { title: t } : {}), ...(was.base !== undefined && b && b !== was.base ? { base: b } : {}) }, { issue: p.issue, repo: was.repo }).then(p.onClose, () => undefined);
        setBusy(false);
    };
    return (
        <Dialog open onClose={() => !busy() && p.onClose()} width={480} title={`Edit #${p.of.number}`} footer={<><button class="btn" disabled={busy()} onClick={() => p.onClose()}>Cancel</button><button class="btn btn-primary" disabled={!changed() || busy()} onClick={() => void save()}><Show when={busy()}><Spinner size={12} /></Show>Save</button></>}>
            <form class="gh-form" onSubmit={(e) => (e.preventDefault(), changed() && void save())}>
                <label class="field"><span class="field-label">Title</span><input class="input" autofocus maxLength={256} readOnly={busy()} value={title()} onInput={(e) => setTitle(e.currentTarget.value)} /></label>
                <Show when={p.base !== undefined}><label class="field"><span class="field-label">Merge into</span><input class="input mono" spellcheck={false} readOnly={busy()} value={base()} onInput={(e) => setBase(e.currentTarget.value)} /></label></Show>
                <button type="submit" hidden />
            </form>
        </Dialog>
    );
}

export function Issue(p: { place: Place; number: number }) {
    const e = createMemo(() => issueEntry(p.place, p.number));
    const v = () => e().data;
    const top = () => v() ?? (github().url ? undefined : rowOf(p.place, "issue", p.number));
    useLive(e, () => undefined);
    // Named as "#12", it can be a pull request.
    createEffect(() => { if (github().either && e().error?.code === "not_found" && !v()) openGithub({ ...github(), page: "pulls", either: undefined }); });
    const [starting, setStarting] = createSignal(false);
    const [editing, setEditing] = createSignal(false);
    const start = async () => {
        setStarting(true);
        await startIssue(p.place, v()!);
        setStarting(false);
    };
    const end = (action: { open: boolean; dropped?: boolean }) => doing(act(p.place, p.number, { do: "state", ...action }, { issue: true }));
    const may = () => v()!.mine || v()!.about.canWrite;
    return (
        <Repo.Provider value={() => repoAt(v()?.url)}>
            <Bar title={`#${p.number}`} back={goBack}>
                <Show when={v()}>{(d) => <><button class="btn btn-sm" classList={{ "btn-primary": d().state === "open" }} disabled={starting()} onClick={() => void start()}><Show when={starting()} fallback={<Play size={13} />}><Spinner size={12} /></Show>Start a session</button><More of={d()} place={p.place} onEdit={() => setEditing(true)} /></>}</Show>
            </Bar>
            <Show when={v()}><Old of={e()} /></Show>
            <div class="gh-main">
                <Show when={v() || !e().error} fallback={<Trouble place={p.place} error={e().error!} retry={() => void e().load()} />}>
                    <div class="gh-item">
                        <Show when={top()}>{(h) => <Hero of={h()} state={<span class="gh-pill" data-state={h().state}><IssueIcon state={h().state} size={14} />{ISSUE_WORDS[h().state]}</span>}><Show when={h().comments}><span class="gh-dim">{plural(h().comments, "comment")}</span></Show></Hero>}</Show>
                        <Show when={v()} fallback={<Waiting rows={6} />}>
                            {(d) => (
                                <>
                                    <div class="gh-cols">
                                        <div class="gh-talk">
                                            <div class="gh-card"><Said place={p.place} number={d().number} issue description={{ canEdit: d().canEdit }} comment={{ id: d().id, author: d().author, body: d().body, at: d().createdAt, url: d().url }} /></div>
                                            <Timeline place={p.place} of={d()} issue />
                                            <Composer place={p.place} number={d().number} issue me={{ login: d().about.me }} extra={
                                                <Show when={may()}><Show when={d().state === "open"} fallback={<button type="button" class="btn btn-sm btn-ghost" onClick={() => end({ open: true })}>Reopen</button>}>
                                                    <Drop label="Close issue" class="btn btn-sm btn-ghost" trigger={<>Close issue<Caret /></>} width={200}>{(close) => <><Item icon={<IssueIcon state="done" size={14} />} onPick={() => (close(), end({ open: false }))}>Done</Item><Item icon={<IssueIcon state="dropped" size={14} />} onPick={() => (close(), end({ open: false, dropped: true }))}>Not planned</Item></>}</Drop>
                                                </Show></Show>
                                            } />
                                        </div>
                                        <aside class="gh-side">
                                            <Show when={d().pulls.length}><section class="gh-part"><header><h3>Pull requests</h3></header><ul class="gh-people">{d().pulls.map((x) => <li><button class="gh-ref" disabled={Boolean(x.repo)} onClick={() => openGithub({ page: "pulls", number: x.number })}><PullIcon state={x.state} size={14} /><span>{x.repo ?? ""}#{x.number}</span><span class="gh-dim">{PULL_WORDS[x.state]}</span></button></li>)}</ul></section></Show>
                                            <Assignees place={p.place} of={d()} issue />
                                            <Labels place={p.place} of={d()} issue />
                                        </aside>
                                    </div>
                                    <Show when={editing()}><EditDialog place={p.place} of={d()} issue onClose={() => setEditing(false)} /></Show>
                                </>
                            )}
                        </Show>
                    </div>
                </Show>
            </div>
        </Repo.Provider>
    );
}
