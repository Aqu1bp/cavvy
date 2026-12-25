// What changed: the views the window's diff reader offers (gui/src/components/ReviewPane.tsx), the files of the one
// picked, and each file's lines once it's opened. A file is a view of its own, so opening one sends that one.

import { createEffect, createMemo, createRoot, createSignal, on, onCleanup, untrack } from "solid-js";
import type { DiffLine, GitFileDiff, GitPrInfo, GitScope } from "@shared/protocol";
import { BLURB, fileTag, kindOf } from "../../../../gui/src/components/ReviewPane";
import { expand, gaps, shapeOf } from "../../../../gui/src/lib/diff-expand";
import { ago, plural } from "@words/format";
import { buildComment, linesLabel } from "@words/review-comments";
import { viewLabel, viewMenu } from "../../../../gui/src/lib/review-menu";
import { pieceDiffs, shownFor, SINCE } from "../../../../gui/src/lib/review-stack";
import { incompleteLine, unrecorded } from "../../../../gui/src/lib/turn-places";
import { pickScope, pickWorktree, ownOnScreen, requestWorktree, type ReviewPlace } from "../../../../gui/src/lib/worktree-work";
import { app, homeOn, rpc, rpcFor, type SessionHandle } from "../../../../gui/src/state/app";
import { handleFor } from "../../../../gui/src/state/handles";
import { toast } from "../../../../gui/src/state/toasts";
import { changedOutside, commitUnavailable, fetchGitChanges, refreshGitChanges, sessionReadReady, sessionShown, useGitChanges, type ReviewScope } from "../../../../gui/src/state/changes";
import { inView } from "../../../../gui/src/state/github";
import { setPrefs, prefs } from "../../../../gui/src/state/prefs";
import { newCommentId, reviewComments } from "../../../../gui/src/state/review-comments";
import { review, setReview, setCommitRequest } from "../../../../gui/src/state/ui";
import { act } from "../act";
import { asked, page, type PageRow } from "../page";
import { short } from "../paths";
import { diffRows } from "../rows";
import { view } from "../view";

type File = GitFileDiff;
const prLine = (p: GitPrInfo) => ({ num: `#${p.number}`, text: p.title, state: `${p.state} · ${p.checks} checks`, url: p.url, number: p.number });
/** A collapsed folder or a nested repository can't be. */
const canCommit = (f: File) => f.kind !== "folder" && f.kind !== "repo";
const keyOf = (f: File) => f.pathToken ?? f.path;
const readers = new Map<string, ReturnType<typeof makeReader> & { end: () => void }>();

/** What a session's reader is looking at, for as long as its session is held: it reopens the way it was left. */
function makeReader(h: SessionHandle) {
    return createRoot((end) => {
        const [place, setPlace] = createSignal<ReviewPlace>({ scope: "session" });
        const [turn, setTurn] = createSignal<number>();
        const [commit, setCommit] = createSignal<string>();
        const [jump, setJump] = createSignal<{ key: string; n: number }>();
        const away = () => place().worktree !== undefined;
        const scope = (): ReviewScope => (away() ? place().scope : shownFor(place().scope, sessionShown(h.id)));
        const gitScope = (): GitScope => (scope() === "cavvy" ? "uncommitted" : (scope() as GitScope));
        // Read only while one of its screens is open.
        const [open, setOpen] = createSignal(0);
        const on_ = () => open() > 0;
        const [git] = useGitChanges(() => (on_() ? h : ({ ...h, ready: () => false } as SessionHandle)), gitScope, () => (gitScope() === "branch" ? place().base : undefined), () => (gitScope() === "turn" ? turn() : undefined), () => place().worktree, () => (gitScope() === "commit" ? commit() : undefined), { first: true });
        // Outside a repository, what Cavvy's own edits changed is all there is.
        const plain = () => git()?.repo === false && !away();
        const own = asked(() => (untrack(plain) ? rpc.call("session.changes", { id: h.id }) : undefined));
        createEffect(on([() => plain() && on_(), () => h.view.state.edits], ([want]) => want && void own.again()));
        const files = createMemo((): File[] => ((plain() ? own.get()?.files : git()?.files) ?? []) as File[]);
        // The branch's pull request, asked for as its view is opened and again at most once a minute (PublishStatus).
        const [pr, setPr] = createSignal<GitPrInfo | "failed">();
        let asked_ = 0;
        createEffect(on([() => on_() && scope() === "branch" && !away() && sessionReadReady(h) && h.view.state.trusted, changedOutside], ([want]) => {
            if (!want || Date.now() - asked_ < 60_000) return;
            asked_ = Date.now();
            rpc.call("session.gitPrState", { id: h.id }).then((r) => setPr(r.pr), () => setPr("failed"));
        }));
        return { h, end, pr, place, setPlace, turn, setTurn, commit, setCommit, jump, setJump, away, scope, git, plain, files, setOpen, loading: () => git.loading };
    });
}
/** Whether there's a file to open (ReviewPane.tsx `onOpen`). */
const opens = (f: Parameters<typeof kindOf>[0]) => (f.change ?? f.status) !== "deleted" && f.kind !== "repo" && f.kind !== "submodule";
export function readerFor(id: string) {
    const h = handleFor(id);
    if (!h) return undefined;
    let r = readers.get(id);
    if (!r || r.h !== h) {
        // Those of sessions the app let go of go too: each holds its whole conversation.
        for (const [k, old] of readers) if (untrack(() => handleFor(k)) !== old.h) old.end(), readers.delete(k);
        readers.set(id, (r = untrack(() => makeReader(h))));
    }
    return r;
}

/** Opened from somewhere that says which: the changes card's file, a turn's, another worktree's. */
createRoot(() =>
    createEffect(
        on(review, (r) => {
            if (!r) return;
            const id = (r as { id?: string }).id;
            const reader = id ? readerFor(id) : undefined;
            if (!reader) return;
            reader.setPlace((c) => (r.worktree !== undefined ? { ...requestWorktree(c, r.worktree), ...(r.turnId !== undefined ? { scope: "turn" as const } : {}) } : r.scope || r.turnId !== undefined ? pickScope(pickWorktree(c, undefined), r.scope ?? "turn") : c));
            reader.setTurn(r.turnId);
            if (r.path !== undefined) reader.setJump({ key: r.token ?? r.path, n: (reader.jump()?.n ?? 0) + 1 });
        }),
    ),
);

view<{ id: string }>("changes", ({ id }) => {
    const r = createMemo(() => readerFor(id));
    createEffect(() => {
        const x = r();
        x?.setOpen((n) => n + 1);
        onCleanup(() => x?.setOpen((n) => n - 1));
    });
    return () => {
        const x = r();
        if (!x) return null;
        const g = x.git();
        const files = x.files();
        const scope = x.plain() ? "cavvy" : x.scope();
        // Commit and Push at the foot, when the window has them: this folder's own work, in a view that has what's left to commit.
        const free = !commitUnavailable(x.h);
        const foot = g && g.repo !== false && ownOnScreen(x.place().worktree, scope, g) ? { commit: scope === "uncommitted" ? free && !g.error && files.some(canCommit) : scope === "session" ? free : undefined, push: free } : undefined;
        const comments = reviewComments.list(id);
        // A file as it is now, where the session works: another worktree's isn't there to open.
        const here = ownOnScreen(x.place().worktree, scope, g);
        return {
            title: viewLabel(scope, x.turn(), g?.turns), sub: x.away() ? (g?.head?.branch ?? short(x.place().worktree!)) : g?.head?.branch, away: x.away() || undefined,
            loading: (!g && !x.plain()) || undefined, busy: x.loading() || undefined, error: g?.error, reason: g?.repo === false ? g.reason : unrecorded(g, scope) ? "Changes not recorded" : undefined, aside: g?.setAside,
            // What was left out, one by one, under the line that sums it up.
            left: g?.incomplete && !unrecorded(g, scope) ? g.notes : undefined, notes: g && !unrecorded(g, scope) && (g.incomplete || g.notes?.length) ? [g.incomplete ? incompleteLine(g.notes).text : g.notes![0]!] : undefined,
            add: files.reduce((n, f) => n + f.added, 0), del: files.reduce((n, f) => n + f.removed, 0), more: g?.more || undefined, vs: scope === "branch" ? g?.base?.ref : undefined,
            commit: g?.commit && { sha: g.commit.sha.slice(0, 7), subject: g.commit.subject, author: g.commit.author },
            files: files.map((f) => {
                const cut = f.path.lastIndexOf("/");
                return { key: keyOf(f), dir: cut >= 0 ? f.path.slice(0, cut + 1) : undefined, name: f.path.slice(cut + 1), add: f.added, del: f.removed, kind: kindOf(f), tag: fileTag(f), since: f.since && SINCE[f.since], comments: comments.filter((c) => (c.fileKey ?? c.path) === keyOf(f)).length || undefined, opens: (here && opens(f)) || undefined };
            }),
            jump: x.jump(), foot, pr: scope !== "branch" || x.away() ? undefined : typeof x.pr() === "object" ? { ...prLine(x.pr() as GitPrInfo), on: inView(id)?.at.there?.on, cwd: inView(id)?.cwd } : x.pr() ? { text: "Couldn't check the pull request" } : undefined, comments: comments.length || undefined, spaces: !prefs.reviewIgnoreWhitespace, git: g?.repo,
        };
    };
});

/** One file's lines, asked for when the list left them out, with the runs opened between its hunks. */
view<{ id: string; key: string }>("file-diff", ({ id, key }) => {
    const r = createMemo(() => readerFor(id));
    const file = createMemo(() => r()?.files().find((f) => keyOf(f) === key));
    const [got, setGot] = createSignal<File>();
    const [error, setError] = createSignal<string>();
    const [opened, setOpened] = createSignal<ReadonlySet<number>>(new Set());
    const [whole, setWhole] = createSignal<File>();
    const ask = async (full: boolean) => {
        const x = r()!;
        const f = file()!;
        const v = await fetchGitChanges(id, x.scope() as GitScope, x.scope() === "branch" ? x.place().base : undefined, f.pathToken ? undefined : f.path, x.scope() === "turn" ? x.turn() : undefined, x.place().worktree, f.pathToken, { commit: x.scope() === "commit" ? x.commit() : undefined, full });
        return { file: v.files.find((n) => keyOf(n) === key), error: v.error };
    };
    createEffect(on(file, (f) => {
        if (!f?.deferred) return;
        void ask(false).then((v) => (v.file ? (setGot(v.file), setError(undefined)) : (setGot(undefined), setError(v.error ?? "Its lines didn't come. Refresh to see them."))));
    }));
    const shown = () => (file()?.deferred ? got() : file());
    createEffect(on(() => shown() && shapeOf(shown()!), () => (setOpened(new Set<number>()), setWhole(undefined)), { defer: true }));
    act({
        /** The lines hidden before hunk `at`. */
        async [`gap:${id}:${key}`](p) {
            const s = shown();
            if (!s) return;
            let all = whole();
            if (!all) {
                const v = await ask(true);
                if (!v.file) return toast(v.error ?? "Couldn't load the file", "warn");
                setWhole((all = v.file));
            }
            const next = new Set(opened()).add(p.at);
            if (expand(s, all, next).stale.includes(p.at)) {
                const g = gaps(s).find((x) => x.at === p.at);
                const reached = Math.max(0, ...all.hunks.flatMap((h) => h.lines.map((l) => l.b ?? 0)));
                return toast(all.truncated && g && g.newFrom + g.count - 1 > reached ? "Too long to show here." : "The file changed. Refresh to see it.", "warn");
            }
            setOpened(next);
        },
        /** A comment on the lines from `from` to `to` (as `lines` below numbers them). */
        [`comment:${id}:${key}`](p) {
            const s = drawn();
            const f = file();
            if (!s || !f) return;
            const flat = s.hunks.flatMap((h, i) => h.lines.map((l) => ({ l, h: i })));
            const at = Math.min(p.from, p.to);
            const end = Math.max(p.from, p.to);
            const hunk = flat[at]?.h;
            const inHunk = (from: number, to: number): DiffLine[] => flat.slice(Math.max(0, from), to).filter((x) => x.h === hunk).map((x) => x.l);
            const c = buildComment({ id: newCommentId(), path: f.path, fileKey: f.pathToken, lines: inHunk(at, end + 1), before: inHunk(at - 2, at), after: inHunk(end + 1, end + 3), text: p.text });
            if (c) reviewComments.add(id, c);
        },
    });
    const drawn = () => {
        const s = shown();
        return s && opened().size && whole() ? { ...s, hunks: expand(s, whole(), opened()).hunks } : s;
    };
    return () => {
        const f = file();
        const s = drawn();
        if (!f) return { gone: true };
        if (!s) return error() ? { error: error() } : { loading: true };
        const hidden = s.pieces?.length || r()?.plain() ? [] : opened().size && whole() ? expand(shown()!, whole(), opened()).before : gaps(s).reduce<(ReturnType<typeof gaps>[number] | undefined)[]>((l, g) => ((l[g.at] = g), l), []);
        const pieces = pieceDiffs(s);
        const where = f.pathToken ?? f.path;
        return {
            note: s.note, cut: s.truncated || undefined, add: s.added, del: s.removed,
            pieces: pieces ? pieces.map((p) => ({ label: p.label, add: p.diff.added, del: p.diff.removed, ...diffRows(p.diff) })) : undefined,
            // Hunks apart, with how many lines are hidden before each (and after the last).
            hunks: pieces ? undefined : s.hunks.map((h, i) => ({ gap: hidden[i] && { at: hidden[i]!.at, n: hidden[i]!.count }, lines: diffRows({ ...s, hunks: [h] }).lines })),
            last: pieces ? undefined : hidden[s.hunks.length] && { at: hidden[s.hunks.length]!.at, n: hidden[s.hunks.length]!.count },
            comments: reviewComments.list(id).filter((c) => (c.fileKey ?? c.path) === where).map((c) => ({ id: c.id, at: linesLabel(c), side: c.end.side, line: c.end.line, text: c.text })),
        };
    };
});

// ---- before a session: the folder it would work in (gui/src/components/ProjectChanges.tsx)

const folder = createRoot(() => {
    const got = asked(() => (app.homeCwd ? rpcFor(undefined).call("git.changes", { cwd: app.homeCwd }) : undefined));
    return got;
});
/** Whose changes `folder` holds: another folder's, or another machine's, aren't shown for this one's. */
let folderOf: string | undefined;
view("folder-changes", () => {
    const at = () => `${homeOn()}\0${app.homeCwd}\0${changedOutside()}`;
    createEffect(on(at, () => {
        const now = `${homeOn()}\0${app.homeCwd}`;
        if (folderOf !== now) folder.set(undefined as never);
        folderOf = now;
        void folder.again();
    }));
    return () => {
        const g = folder.get();
        return {
            title: "Changes", sub: g?.head?.branch, loading: !g && !folder.error() ? true : undefined, error: folder.error(), reason: g?.repo === false ? "Not a Git repository" : undefined,
            add: g?.added ?? 0, del: g?.removed ?? 0, more: g?.more || undefined,
            files: (g?.files ?? []).map((f) => {
                const cut = f.path.lastIndexOf("/");
                return { key: f.path, dir: cut >= 0 ? f.path.slice(0, cut + 1) : undefined, name: f.path.slice(cut + 1), add: f.added, del: f.removed, kind: kindOf(f), tag: fileTag(f), opens: opens(f) || undefined };
            }),
        };
    };
});
view<{ key: string }>("folder-diff", ({ key }) => {
    // `null`: it has no changes any more.
    const got = asked(() => (app.homeCwd ? rpcFor(undefined).call("git.changes", { cwd: app.homeCwd, path: key }).then((g) => g.files.find((x) => x.path === key) ?? null) : undefined));
    createEffect(on(folder.get, () => void got.again(), { defer: true }));
    return () => {
        const s = got.get();
        if (got.error()) return { error: got.error() };
        if (s === null) return { gone: true };
        if (!s) return { loading: true };
        return { note: s.note ?? (s.hunks.length ? undefined : "No lines to show"), cut: s.truncated || undefined, add: s.added, del: s.removed, hunks: s.hunks.map((h) => ({ lines: diffRows({ ...s, hunks: [h] }).lines })) };
    };
});

/** Which changes: the views, the recorded turns, the commits and the repository's worktrees. */
page<{ id: string }>("changes-view", ({ id }) => {
    const r = readerFor(id);
    const [log, setLog] = createSignal(false);
    const trees = asked(() => rpc.call("session.worktrees", { id }));
    const commits = asked(() => (log() ? rpc.call("session.gitLog", { id, worktree: r?.place().worktree }) : undefined));
    createEffect(on(log, (o) => o && void commits.again(), { defer: true }));
    act({ "changes.log": () => void setLog((v) => !v) });
    return () => {
        if (!r) return undefined;
        const g = r.git();
        const m = viewMenu({ place: r.place(), turnId: r.turn(), repo: g?.repo !== false, reason: g?.reason, turns: g?.turns, busy: r.h.view.state.busy, branch: g?.head?.branch, base: g?.base?.ref, session: sessionShown(id) });
        const all = trees.get() ?? [];
        return {
            title: "Which changes",
            sections: [
                { rows: m.views.map((v): PageRow => ({ k: "row", id: v.scope, label: v.label, detail: v.disabled ?? v.desc ?? BLURB[v.scope], on: v.on, off: Boolean(v.disabled), do: ["changes.scope", { id, scope: v.scope }], closes: true })) },
                r.scope() === "branch" && Boolean(g?.bases.length) && { title: "Compared with", rows: g!.bases.slice(0, 30).map((b, i): PageRow => ({ k: "row", id: `base:${b}`, label: b, mono: true, on: b === g!.base?.ref, do: ["changes.base", { id, base: g!.baseTokens?.[i] ?? b }], closes: true })) },
                Boolean(m.turns.length) && { title: "Recorded turns", rows: m.turns.map((t): PageRow => ({ k: "row", id: `t${t.id}`, label: `${t.label} · ${t.prompt}`, value: t.disabled ?? ago(t.startedAt), on: t.on, off: Boolean(t.disabled), do: ["changes.turn", { id, turn: t.id }], closes: true })) },
                g?.repo !== false && { title: "Commits", rows: [!log() && { k: "row", id: "log", label: "Show commits", do: ["changes.log"] }, log() && !commits.get() && { k: "wait", id: "w", label: "Loading" }, ...(commits.get()?.commits ?? []).map((c): PageRow => ({ k: "row", id: c.sha, label: c.subject, detail: `${c.sha.slice(0, 7)} · ${c.author}`, on: r.scope() === "commit" && r.commit() === c.sha, do: ["changes.commit", { id, sha: c.sha }], closes: true }))] },
                all.length > 1 && { title: "Worktree", rows: all.map((w): PageRow => ({ k: "row", id: w.path, label: w.current ? "Session's folder" : (w.branch ?? w.path.split("/").pop()!), detail: w.current ? w.branch : short(w.path), mono: !w.current && Boolean(w.branch), on: r.place().worktree === undefined ? w.current : w.path === r.place().worktree, off: !w.exists, do: ["changes.worktree", { id, path: w.current ? undefined : w.path }], closes: true })) },
                { rows: [{ k: "toggle", id: "ws", label: "Show whitespace changes", on: !prefs.reviewIgnoreWhitespace, do: ["changes.spaces"] }] },
            ],
        };
    };
});

const at = (id: string, f: (r: NonNullable<ReturnType<typeof readerFor>>) => void) => {
    const r = readerFor(id);
    if (r) f(r);
};
act({
    /** To a session's changes: its own view, or the one a card names. */
    "changes.open": (p) => void setReview({ ...p, scope: p.scope, turnId: p.turn } as never),
    "changes.scope": (p) => at(p.id, (r) => void r.setPlace((c) => pickScope(c, p.scope))),
    "changes.base": (p) => at(p.id, (r) => void r.setPlace((c) => ({ ...c, base: p.base }))),
    "changes.turn": (p) => at(p.id, (r) => (r.setTurn(p.turn), void r.setPlace((c) => pickScope(c, "turn")))),
    "changes.commit": (p) => at(p.id, (r) => (r.setCommit(p.sha), void r.setPlace((c) => pickScope(c, "commit")))),
    "changes.worktree": (p) => at(p.id, (r) => void r.setPlace((c) => pickWorktree(c, p.path))),
    "changes.spaces": () => setPrefs("reviewIgnoreWhitespace", (v) => !v),
    "changes.refresh": () => (refreshGitChanges(), app.activeId ? undefined : folder.again()),
    /** This session's list has what's committed too, so what's left is read first, as the window does. */
    async "changes.ask"(p) {
        const r = readerFor(p.id);
        if (r?.scope() === "session") {
            const left = await fetchGitChanges(p.id, "uncommitted");
            if (left.repo && !left.error && !left.files.some(canCommit)) return void toast("Nothing to commit");
        }
        setCommitRequest({ id: p.id });
    },
    "comment.remove": (p) => reviewComments.remove(p.id, p.comment),
});
export { plural };
