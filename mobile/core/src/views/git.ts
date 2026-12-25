// Committing, pushing, branches and pull requests: the window's dialogs (CommitDialog, PublishDialog, GitBranches) as pages.

import { createEffect, createMemo, createSignal, on, untrack } from "solid-js";
import type { GitChangesInfo, GitFileDiff, GitPrListInfo, GitPublishInfo } from "@shared/protocol";
import { afterGit, folderAt, openPrSession, prNumber, projectAt, prRef, syncWords } from "../../../../gui/src/components/GitBranches";
import { publishError, remoteAt } from "../../../../gui/src/components/PublishDialog";
import { ago, plural } from "@words/format";
import { RpcError } from "../../../../gui/src/lib/rpc";
import { newSession, openProject } from "../../../../gui/src/state/actions";
import { gitCommit, gitCommitMessage } from "../../../../gui/src/state/git-commit";
import { activate } from "../../../../gui/src/state/navigation";
import { app, homeOn, machineFor, machineOf, rpc } from "../../../../gui/src/state/app";
import { handleFor } from "../../../../gui/src/state/handles";
import { homeKey, setHomeDirect } from "../../../../gui/src/state/home";
import { toast } from "../../../../gui/src/state/toasts";
import { commitUnavailable, refreshGitChanges } from "../../../../gui/src/state/changes";
import { setCommitRequest, setGitDialog } from "../../../../gui/src/state/ui";
import { act } from "../act";
import { asked, page, tried, type PageRow } from "../page";
import { short } from "../paths";
import { openExternal } from "../platform";
import { homeAgain } from "./home";

const text = (e: unknown) => (e instanceof Error ? e.message : String(e));
const first = (e: unknown) => text(e).split("\n")[0]!.slice(0, 200);
const keyOf = (f: GitFileDiff) => f.pathToken ?? f.path;

page<{ id: string; paths?: string[] }>("commit", ({ id, paths }) => {
    const [message, setMessage] = createSignal("");
    const [picked, setPicked] = createSignal<ReadonlySet<string>>(new Set());
    const [busy, setBusy] = createSignal<"commit" | "message" | "name">();
    const [error, setError] = createSignal<string>();
    const [note, setNote] = createSignal<string>();
    const [toNew, setToNew] = createSignal(false);
    const [name, setName] = createSignal("");
    const can = (f: GitFileDiff) => f.kind !== "folder" && f.kind !== "repo";
    const changes = asked<GitChangesInfo>(async () => {
        const v = await rpc.call("session.gitChanges", { id, scope: "uncommitted" });
        setPicked(new Set(v.files.filter((f) => can(f) && (paths?.includes(keyOf(f)) ?? true)).map(keyOf)));
        return v;
    });
    const files = () => (changes.get()?.files ?? []).filter((f) => can(f) && (paths?.includes(keyOf(f)) ?? true));
    const chosen = () => {
        const l = files().filter((f) => picked().has(keyOf(f)));
        return { paths: l.filter((f) => !f.pathToken).map((f) => f.path), tokens: l.flatMap((f) => (f.pathToken ? [f.pathToken] : [])) };
    };
    const main = () => { const v = changes.get(); return v?.defaultBase?.replace(/^origin\//, "") ?? (["main", "master"].includes(v?.head?.branch ?? "") ? v?.head?.branch : undefined); };
    const warning = () => { const h = changes.get()?.head; return !changes.get() ? undefined : !h?.branch ? "This commit won't be on a branch." : h.branch === main() ? "This is the default branch." : undefined; };
    const blocked = () => commitUnavailable(handleFor(id));
    const work = async (what: "commit" | "message" | "name", f: () => Promise<unknown>) => {
        if (busy()) return;
        setBusy(what);
        setNote(undefined);
        try {
            return await f();
        } catch (e) {
            if (what === "commit") setError(text(e));
            else setNote(first(e));
        } finally {
            setBusy(undefined);
        }
    };
    act({
        "commit.message": (p) => void setMessage(p.text),
        "commit.file": (p) => void setPicked((s) => { const n = new Set(s); if (!n.delete(p.key)) n.add(p.key); return n; }),
        "commit.all": (p) => void setPicked(new Set(p.on ? files().map(keyOf) : [])),
        "commit.toNew": (p) => (setToNew(p.on), p.on && !name() ? calls.name() : undefined),
        "commit.name": (p) => void setName(p.text),
        "commit.suggest": () => calls.name(),
        "commit.generate": () => work("message", async () => { const c = chosen(); setMessage((await gitCommitMessage(id, c.paths, c.tokens)).message); }),
        "commit.go": () =>
            work("commit", async () => {
                setError(undefined);
                const h = changes.get()?.head;
                const c = chosen();
                await gitCommit(id, c.paths, message(), h?.branchToken ? { branchToken: h.branchToken, detached: false } : h?.branch ? { branch: h.branch, detached: false } : { sha: h?.sha, detached: true }, c.tokens, warning() && toNew() ? name().trim() : undefined);
                setCommitRequest(undefined);
                return { close: 1 };
            }),
    });
    const calls = {
        name: () => {
            const h = handleFor(id);
            const about = message().split("\n")[0]!.trim() || h?.view.state.title || h?.view.turns.find((t) => t.prompt)?.prompt?.text || "";
            if (!about.trim()) return void setNote("Write a commit message first.");
            return work("name", async () => void setName((await rpc.call("session.gitBranchName", { id, text: about })).branch));
        },
    };
    return () => {
        const v = changes.get();
        const l = files();
        return {
            title: "Commit", sub: v?.head?.branch, loading: !v && !changes.error(), error: changes.error() ?? (v && !v.repo ? (v.reason ?? "This folder is not a Git repository.") : undefined),
            sections: [
                { title: "Message", foot: note(), rows: [{ k: "field", id: "message", value: message(), placeholder: "What changed", lines: 4, draft: true, do: ["commit.message"] }, { k: "button", id: "generate", label: busy() === "message" ? "Generating…" : "Generate", icon: "sparkles", busy: busy() === "message", off: !picked().size, do: ["commit.generate"] }] },
                { rows: [
                    blocked() ? { k: "note", id: "blocked", label: blocked(), tone: "warning" } : undefined, error() ? { k: "note", id: "error", label: error(), tone: "danger", mono: true } : undefined,
                    warning() ? { k: "toggle", id: "new", label: "Commit to a new branch", detail: toNew() ? undefined : warning(), on: toNew(), do: ["commit.toNew"] } : undefined,
                    warning() && toNew() ? { k: "field", id: "name", mono: true, value: name(), placeholder: busy() === "name" ? "Suggesting…" : "Branch name", draft: true, do: ["commit.name"] } : undefined,
                ] },
                { title: `${picked().size} of ${plural(l.length, "file")}`, rows: l.map((f): PageRow => { const cut = f.path.lastIndexOf("/"); return { k: "row", id: keyOf(f), label: f.path.slice(cut + 1), detail: cut > 0 ? f.path.slice(0, cut) : undefined, mono: true, add: f.added, del: f.removed, on: picked().has(keyOf(f)), do: ["commit.file", { key: keyOf(f) }] }; }) },
            ],
            buttons: [{ k: "button", id: "go", label: busy() === "commit" ? "Committing…" : `Commit ${plural(picked().size, "file")}`, tone: "accent", busy: busy() === "commit", off: Boolean(blocked()) || !picked().size || !message().trim() || (Boolean(warning()) && toNew() && !name().trim()), do: ["commit.go"] }],
        };
    };
});

page<{ id: string }>("publish", ({ id }) => {
    const [title, setTitle] = createSignal("");
    const [body, setBody] = createSignal("");
    const [base, setBase] = createSignal("");
    const [draft, setDraft] = createSignal(false);
    const [sure, setSure] = createSignal(false);
    const [busy, setBusy] = createSignal<"push" | "pr" | "text">();
    const [error, setError] = createSignal<{ text?: string; raw?: string }>();
    const [note, setNote] = createSignal<string>();
    const info = asked<GitPublishInfo>(async () => {
        const v = await rpc.call("session.gitPublishInfo", { id });
        setTitle(v.title), setBody(v.body), setBase(v.base ?? "");
        return v;
    });
    const baseOr = () => base().trim() || info.get()?.base || "";
    const blocked = () => commitUnavailable(handleFor(id))?.replace(/committing/g, "publishing").replace("Git runs the repository's hooks", "Git transports can run configured programs");
    const open = () => info.get()?.pr?.state === "open" || info.get()?.pr?.state === "draft";
    const prs = () => { const v = info.get(); return Boolean(v?.gh) && !(v?.base && v.base === v.target) && !open(); };
    const publish = async (action: "push" | "pr") => {
        const v = info.get();
        if (!v || busy()) return;
        setBusy(action);
        setError(undefined);
        try {
            const r = await rpc.call("session.gitPublish", { id, fingerprint: v.fingerprint, action, confirmProtected: sure(), base: baseOr(), title: title(), body: body(), draft: draft() });
            refreshGitChanges();
            const pr = r.pr;
            toast(pr && r.created ? `Created PR #${pr.number}` : pr ? `Pushed ${v.remote}/${v.target} · PR #${pr.number}` : `Pushed ${v.remote}/${v.target}`, "success", pr ? { label: "Open", run: () => void openExternal(pr.url) } : undefined);
            return { close: 1 };
        } catch (e) {
            const code = (e as { code?: string }).code;
            if (code === "sign_in") info.set({ ...v, gh: false, ghSignedOut: true });
            else setError(publishError(text(e), code));
        } finally {
            setBusy(undefined);
        }
    };
    act({
        "publish.title": (p) => void setTitle(p.text), "publish.body": (p) => void setBody(p.text), "publish.base": (p) => void setBase(p.text), "publish.draft": (p) => void setDraft(p.on), "publish.sure": (p) => void setSure(p.on),
        "publish.go": (p) => publish(p.action),
        async "publish.generate"() {
            setBusy("text");
            setNote(undefined);
            try {
                const r = await rpc.call("session.gitPrText", { id, base: baseOr() || undefined });
                setTitle(r.title), setBody(r.body);
            } catch (e) {
                setNote(first(e));
            } finally {
                setBusy(undefined);
            }
        },
        "publish.signIn": () => void rpc.call("session.askSignIn", { id, target: "gh" }).then((r) => r === "signed-in" && toast("Signed in to GitHub", "success"), (e) => toast(text(e), "error")),
    });
    return () => {
        const v = info.get();
        const why = info.error();
        if (!v) return { title: "Push", sections: [], loading: !why, error: why && `Can't push: ${/^[A-Z][a-z]/.test(why) ? why[0]!.toLowerCase() + why.slice(1) : why}` };
        const ready = !busy() && !blocked() && (!v.protected || sure());
        return {
            title: prs() ? "Push or open a pull request" : "Push",
            sections: [
                { rows: [
                    { k: "row", id: "branch", label: "Push", value: v.branch, mono: "value" }, { k: "row", id: "to", label: "To", value: `${v.remote}/${v.target}`, detail: remoteAt(v.destination), mono: "value" },
                    (!v.hasUpstream && v.ahead == null) || (v.ahead != null && v.behind != null) ? { k: "row", id: "commits", label: "Commits", value: !v.hasUpstream && v.ahead == null ? "New branch" : [v.ahead ? `${v.ahead} to push` : "", v.behind ? `${v.behind} behind` : ""].filter(Boolean).join(", ") || "Up to date" } : undefined,
                    v.pr && { k: "row", id: "pr", label: `#${v.pr.number} ${v.pr.title}`, value: v.pr.state, do: ["open", { url: v.pr.url }] },
                ] },
                { rows: [
                    v.protected && { k: "toggle", id: "sure", label: "Push to this protected branch", on: sure(), do: ["publish.sure"] },
                    v.prError ? { k: "note", id: "prerror", tone: "warning", label: `PR state unavailable: ${v.prError}` } : undefined, blocked() ? { k: "note", id: "blocked", tone: "warning", label: blocked() } : undefined,
                    error()?.text ? { k: "note", id: "error", tone: "danger", label: error()!.text } : undefined, error()?.raw ? { k: "code", id: "raw", value: error()!.raw } : undefined,
                    !v.gh && { k: "note", id: "gh", label: v.ghSignedOut ? "Pull requests need GitHub." : "Pull requests need the GitHub CLI." }, v.ghSignedOut && { k: "button", id: "signin", label: "Sign in to GitHub", do: ["publish.signIn"], closes: true }, !v.gh && v.compareUrl && { k: "button", id: "compare", label: "Compare on GitHub", do: ["open", { url: v.compareUrl }] },
                ] },
                prs() && { title: "Pull request", foot: note(), rows: [
                    { k: "field", id: "title", value: title(), placeholder: "Title", draft: true, do: ["publish.title"] }, { k: "field", id: "body", value: body(), placeholder: "Description", lines: 6, draft: true, do: ["publish.body"] },
                    { k: "button", id: "generate", icon: "sparkles", label: busy() === "text" ? "Generating…" : "Generate", busy: busy() === "text", do: ["publish.generate"] },
                ] },
                prs() && { rows: [{ k: "field", id: "base", label: "Base branch", mono: true, value: base(), placeholder: v.base ?? "main", draft: true, do: ["publish.base"] }, { k: "toggle", id: "draft", label: "Draft", on: draft(), do: ["publish.draft"] }] },
            ],
            buttons: [
                prs() && { k: "button", id: "pr", label: "Open pull request", tone: "accent", busy: busy() === "pr", off: !ready || !title().trim() || !baseOr(), do: ["publish.go", { action: "pr" }] },
                { k: "button", id: "push", label: busy() === "push" ? "Pushing…" : "Push", tone: prs() ? undefined : "accent", busy: busy() === "push", off: !ready, do: ["publish.go", { action: "push" }] },
            ],
        };
    };
});

/** The branches of a session's folder (or Home's), or its open pull requests. */
page<{ kind?: "branch" | "pr"; cwd?: string; id?: string; query?: string }>("git", (o) => {
    const p = { ...o, cwd: o.cwd ?? handleFor(o.id)?.view.state.cwd ?? app.homeCwd! };
    const [kind, setKind] = createSignal(p.kind ?? "branch");
    const [q, setQ] = createSignal(p.query ?? "");
    const [busy, setBusy] = createSignal<string>();
    const [note, setNote] = createSignal<{ text: string; tone?: "danger" | "warning"; trust?: string; signIn?: boolean }>();
    const where = { cwd: p.cwd, ...(p.id ? { sessionId: p.id } : {}) };
    const at = folderAt(p.id);
    const link = at.link;
    const sync = asked(() => link.call("git.sync", where).catch(() => undefined));
    const list = asked(() => link.call("git.branches", where));
    const mine = asked(() => (p.id ? rpc.call("session.gitPrState", { id: p.id }).then((r) => r.pr, () => undefined) : undefined));
    const prs = asked<GitPrListInfo | undefined>(() => (kind() === "pr" ? link.call("git.pullRequests", where) : undefined));
    createEffect(on(kind, () => void prs.again(), { defer: true }));
    const done = () => (setGitDialog(undefined), { close: 1 });
    /** What was tried, to try again once the folder it needs is trusted. */
    let retry: (() => unknown) | undefined;
    const run = async <T>(what: string, say: string, f: () => Promise<T>, then: (r: T) => unknown): Promise<unknown> => {
        if (busy()) return;
        retry = () => run(what, say, f, then);
        setBusy(what);
        setNote(undefined);
        try {
            const out = then(await f());
            afterGit();
            if (!p.id) homeAgain();
            return out;
        } catch (e) {
            const why = text(e);
            const code = e instanceof RpcError ? e.code : undefined;
            setNote({ text: /^(Can't|Couldn't|Cannot) /.test(why) || !say ? why : `${say}: ${/^[A-Z]([a-z]|\s)/.test(why) ? why[0]!.toLowerCase() + why.slice(1) : why}`, tone: "danger", trust: code === "needs_trust" ? (e as RpcError).folder : undefined, signIn: code === "sign_in" });
            void sync.again();
        } finally {
            setBusy(undefined);
        }
    };
    const start = (ref: string) =>
        run(ref, "", () => link.call("git.prWorktree", { ...where, pr: ref }), async (made) => {
            toast(made.reused ? `Opened #${made.pr.number} in ${made.branch}` : `Checked out #${made.pr.number} on ${made.branch}`, "success");
            await openPrSession(made, at, projectAt(p.id, p.cwd));
            return { ...done(), open: app.activeId };
        });
    act({
        "git.kind": (x) => void setKind(x.value),
        "git.q": (x) => (setQ(x.text), void (note()?.tone === "danger" && setNote(undefined))),
        "git.fetch": () => run("fetch", "Can't fetch", () => link.call("git.fetch", where), (r) => (sync.set(r), void list.again(), setNote({ text: `Fetched ${r.remote}.` }), undefined)),
        "git.pull": () => run("pull", "Can't pull", () => link.call("git.pull", where), (r) => {
            void list.again(), void sync.again();
            setNote(r.result === "pulled" ? { text: `Pulled ${plural(r.pulled ?? r.behind, "commit")} from ${r.upstream}.` } : r.result === "current" ? (r.ahead ? { text: "Nothing to pull." } : undefined) : { text: `Diverged from ${r.upstream}: merge or rebase in a terminal.`, tone: "warning" });
        }),
        "git.switch": (x) => run("switch", `Can't switch to ${x.branch}`, () => link.call("git.switch", { ...where, branch: x.branch, ...(x.remote ? { remote: true } : {}) }), (r) => (toast(r.created ? `Switched to new branch ${r.branch}` : `Switched to ${r.branch}`, "success"), done())),
        "git.create": (x) => run("switch", `Can't create ${x.name.slice(0, 60)}`, () => link.call("git.createBranch", { ...where, name: x.name }), (r) => (toast(`Created ${r.branch}`, "success"), done())),
        async "git.worktree"(x) {
            setGitDialog(undefined);
            if (x.session) return activate(x.session), { close: 1, open: x.session };
            if (p.id) newSession(x.path, machineFor(p.id));
            else await openProject(x.path, true);
            if (app.homeCwd === x.path && app.activeId === undefined) setHomeDirect(homeKey(x.path, homeOn()));
            return { close: 1, home: true };
        },
        "git.pr": (x) => start(x.ref),
        async "git.trust"(x) {
            const again = retry;
            if (await tried(() => link.call("projects.trust", { path: x.folder, trust: true }))) return again?.();
        },
        async "git.signIn"() {
            const id = p.id ?? app.activeId;
            if (id && (await rpc.call("session.askSignIn", { id, target: "gh" })) === "signed-in") void prs.again();
        },
    });
    const onMachine = p.id ? machineOf(p.id) : at.there?.on || undefined;
    const sessionIn = (path: string) => app.sessions.filter((s) => !s.archived && (s.machine ?? "") === (onMachine ?? "") && (s.cwd === path || s.cwd.startsWith(`${path}/`))).sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const branches = createMemo((): PageRow[] => {
        const l = list.get();
        if (!l) return [];
        const query = q().trim();
        const low = query.toLowerCase();
        const match = (b: { name: string }) => !query || b.name.toLowerCase().includes(low);
        const out: PageRow[] = [];
        const n = prRef(query);
        const pr = !query ? mine.get() : undefined;
        const from = `From ${l.current ?? "HEAD"}`;
        if (pr) out.push({ k: "row", id: "openpr", icon: "git.request", label: `Pull request #${pr.number}`, detail: pr.title, do: ["open", { url: pr.url }] });
        if (!query && l.suggested) out.push({ k: "row", id: "suggest", icon: "plus", label: `Create branch ${l.suggested}`, detail: from, do: ["git.create", { name: l.suggested }] });
        if (n) out.push({ k: "row", id: "pr", icon: "git.request", label: `Work on pull request #${n}`, detail: "In a new worktree", do: ["git.pr", { ref: query }] });
        const elsewhere: PageRow[] = [];
        for (const b of l.local.filter(match)) {
            const wt = b.worktree && !b.worktreeGone ? b.worktree : undefined;
            const current = b.name === l.current;
            const there = wt && sessionIn(wt);
            if (wt && !current) elsewhere.push({ k: "row", id: `w:${b.name}`, icon: "folder", mono: true, label: b.name, detail: short(wt), value: there ? "Open" : "New session", do: ["git.worktree", { path: wt, session: there ? there.id : undefined }] });
            else out.push({ k: "row", id: `l:${b.name}`, icon: "git.branch", mono: true, label: b.name, on: current, detail: current ? undefined : b.worktree ? `Folder missing · ${short(b.worktree)}` : b.upstream, value: b.at ? ago(b.at) : undefined, do: current ? undefined : ["git.switch", { branch: b.name }] });
        }
        const tracked = new Set(l.local.map((b) => b.upstream).filter(Boolean));
        out.push(...elsewhere, ...l.remote.filter((b) => match(b) && !tracked.has(b.name)).map((b): PageRow => ({ k: "row", id: `r:${b.name}`, icon: "cloud", mono: true, label: b.name, value: b.at ? ago(b.at) : undefined, do: ["git.switch", { branch: b.name, remote: true }] })));
        if (query && !n && !l.local.some((b) => b.name === query)) out.push({ k: "row", id: "create", icon: "plus", label: `Create branch ${query}`, detail: from, do: ["git.create", { name: query }] });
        return out;
    });
    return () => {
        const pr = kind() === "pr";
        const s = note();
        const tabs: PageRow = { k: "pick", id: "kind", value: kind(), options: [{ id: "branch", label: "Branches" }, { id: "pr", label: "Pull requests" }], do: ["git.kind"] };
        const said: PageRow[] = s ? [{ k: "note", id: "note", label: s.text, tone: s.tone }, ...(s.trust ? [{ k: "button" as const, id: "trust", label: "Trust and continue", do: ["git.trust", { folder: s.trust }] as [string, object] as never }] : []), ...(s.signIn && (p.id ?? app.activeId) ? [{ k: "button" as const, id: "signin", label: "Sign in to GitHub", do: ["git.signIn"] as [string] }] : [])] : [];
        const search = { text: q(), placeholder: pr ? "Number, URL or title" : "Find or create a branch", do: ["git.q"] as [string] };
        if (pr) {
            const query = q().trim();
            const n = prNumber(query);
            const low = query.toLowerCase();
            const found = (prs.get()?.prs ?? []).filter((x) => !low || x.number === n || `#${x.number} ${x.title} ${x.branch} ${x.author}`.toLowerCase().includes(low));
            return {
                title: "Pull requests", search, loading: !prs.get() && prs.busy(), error: prs.error(), empty: query ? "No match. Enter a number or URL." : "No open pull requests.",
                sections: [{ rows: [tabs, ...said] }, { title: prs.get()?.repo, rows: [
                    n !== undefined && !found.some((x) => x.number === n) && { k: "row", id: `n${n}`, label: `Pull request #${n}`, busy: busy() === query, do: ["git.pr", { ref: query }] },
                    ...found.map((x): PageRow => ({ k: "row", id: String(x.number), label: `#${x.number} ${x.title}`, detail: [x.author, x.branch, x.draft ? "Draft" : "", x.fork ? "From a fork" : ""].filter(Boolean).join(" · "), value: x.updatedAt ? ago(x.updatedAt) : undefined, busy: busy() === `#${x.number}`, do: ["git.pr", { ref: `#${x.number}` }] })),
                ] }],
            };
        }
        const y = sync.get();
        return {
            title: "Branches", sub: y?.branch, search, loading: !list.get() && !list.error(), error: list.error(),
            sections: [
                { rows: [tabs, y?.upstream ? { k: "note", id: "sync", label: y.gone ? `${y.upstream} was deleted` : syncWords(y) } : undefined, ...said, ...(y?.upstream ? [] : branches())] },
                Boolean(y?.upstream) && { rows: [{ k: "button", id: "fetch", label: busy() === "fetch" ? "Fetching…" : "Fetch", busy: busy() === "fetch", do: ["git.fetch"] }, !y!.gone && { k: "button", id: "pull", label: busy() === "pull" ? "Pulling…" : "Pull", busy: busy() === "pull", do: ["git.pull"] }] },
                Boolean(y?.upstream) && { rows: branches() },
            ],
        };
    };
});
export { untrack };
