// Committing, pushing, branches and pull requests: the window's dialogs (CommitDialog, PublishDialog, GitBranches) as pages.

import { batch, createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js";
import { pullRequestRows, syncWords } from "../../../../gui/src/lib/branches";
import { branchSearch, createBranchActions } from "../../../../gui/src/state/git-branches";
import { createPublishForm, remoteAt, syncWords as counts } from "../../../../gui/src/lib/publish-form";
import { commitKey, createCommitForm } from "../../../../gui/src/lib/commit-form";
import { ago, plural } from "../../../../gui/src/lib/format";
import { commitActions } from "../../../../gui/src/state/git-commit";
import { app, handleFor, wasDeleted } from "../../../../gui/src/state/app";
import { publishActions } from "../../../../gui/src/state/git-publish";
import { commitRequest, setCommitRequest } from "../../../../gui/src/state/ui";
import { act } from "../act";
import { asked, page, type Page, type PageRow } from "../page";
import { short } from "../paths";
import { homeAgain } from "./home";
import { readerFor } from "./changes";

let nextCommit = 0;
page<{ id: string; paths?: string[] }>("commit", ({ id, paths }) => {
    const form = createCommitForm(commitActions);
    const { view, message, picked, files, blocked, warning, branching, generating, committing, naming } = form;
    // Keep a preflight snapshot in the core. Only the request's id and paths cross to Swift.
    const request = commitRequest();
    void form.open(request?.id === id ? request : { id, paths });
    onCleanup(() => void form.open());
    const [messageAck, ackMessage] = createSignal(0);
    const [nameAck, ackName] = createSignal(0);
    const seq = ++nextCommit;
    const action = (s: string) => `commit.${s}:${seq}`;
    act({
        [action("message")]: (p) => batch(() => { form.edit(p.text); ackMessage(p.edit ?? 0); }),
        [action("file")]: (p) => form.choose(p.key),
        [action("toNew")]: (p) => form.branch(p.on),
        [action("name")]: (p) => batch(() => { form.editName(p.text); ackName(p.edit ?? 0); }),
        [action("suggest")]: form.suggestName,
        [action("generate")]: form.generate,
        [action("undo")]: form.undo,
        [action("go")]: async () => {
            if (await form.commit() && commitRequest() === request) {
                setCommitRequest(undefined);
                return { close: 1 };
            }
        },
    });
    const rows = createMemo(() => files().map((f): PageRow => {
        const cut = f.path.lastIndexOf("/");
        const key = commitKey(f);
        return { k: "row", id: key, label: f.path.slice(cut + 1), detail: cut > 0 ? f.path.slice(0, cut) : undefined,
            mono: true, add: f.added, del: f.removed, on: picked().has(key), off: committing() || undefined, do: [action("file"), { key }] };
    }));
    return () => ({
        title: "Commit", sub: view()?.head?.branch, loading: form.loading(), error: !view()?.repo ? form.error() : undefined,
        sections: [
            { title: "Message", foot: form.genError(), rows: [
                { k: "field", id: "message", value: message(), ack: messageAck(), placeholder: "What changed", lines: 4, draft: true, off: committing(), do: [action("message")] },
                { k: "button", id: "generate", label: generating() ? "Generating…" : "Generate", icon: "sparkles", busy: generating(), off: !form.ready() || committing(), do: [action("generate")] },
                form.before() !== undefined && !generating() && { k: "button", id: "undo", label: "Undo", icon: "arrow.uturn.backward", off: committing(), do: [action("undo")] },
            ] },
            { foot: form.nameNote()?.error, rows: [
                blocked() ? { k: "note", id: "blocked", label: blocked(), tone: "warning" } : undefined,
                view()?.repo && form.error() ? { k: "note", id: "error", label: form.error(), tone: "danger", mono: true } : undefined,
                warning() && { k: "toggle", id: "new", label: "Commit to a new branch", detail: branching() ? undefined : warning(), on: branching(), off: committing(), do: [action("toNew")] },
                branching() && { k: "field", id: "name", mono: true, value: form.newName(), ack: nameAck(), placeholder: naming() ? "Suggesting…" : "Branch name", draft: true, off: committing(), do: [action("name")] },
                branching() && { k: "button", id: "suggest", label: naming() ? "Suggesting…" : "Suggest", icon: "sparkles", busy: naming(), off: committing(), do: [action("suggest")] },
            ] },
            { title: `${picked().size} of ${plural(files().length, "file")}`, rows: rows() },
        ],
        buttons: [{ k: "button", id: "go", label: committing() ? "Committing…" : `Commit ${plural(picked().size, "file")}`, tone: "accent", busy: committing(), off: !form.canSubmit(), do: [action("go")] }],
    });
});

let nextPublish = 0;
page<{ id: string }>("publish", ({ id }) => {
    const form = createPublishForm(publishActions);
    const { view, title, body, base, draft, confirmed, pending, busy, error, blocked, prs, generating, drafted, genError } = form;
    void form.open(id);
    onCleanup(() => void form.open());
    const seq = ++nextPublish;
    const action = (name: string) => `publish.${name}:${seq}`;
    const [titleAck, ackTitle] = createSignal(0);
    const [bodyAck, ackBody] = createSignal(0);
    act({
        [action("title")]: (p) => batch(() => { form.setTitle(p.text); ackTitle(p.edit ?? 0); }),
        [action("body")]: (p) => batch(() => { form.setBody(p.text); ackBody(p.edit ?? 0); }),
        [action("base")]: (p) => form.setBase(p.text),
        [action("draft")]: (p) => void form.setDraft(p.on),
        [action("sure")]: (p) => void form.setConfirmed(p.on),
        [action("go")]: async (p) => {
            const result = await form.publish(p.action);
            if (!result?.current()) return;
            readerFor(id)?.pull.published(result.pr, result.branch);
            return { close: 1 };
        },
        [action("generate")]: form.generate,
        [action("undo")]: form.undoDraft,
        [action("signIn")]: () => void form.signIn(),
    });
    return () => {
        const v = view();
        if (!v) return { title: "Push", sections: [], loading: form.loading(), error: error()?.text };
        return {
            title: prs() ? "Push or open a pull request" : "Push",
            sections: [
                { rows: [
                    { k: "row", id: "branch", label: "Push", value: v.branch, mono: "value" }, { k: "row", id: "to", label: "To", value: `${v.remote}/${v.target}`, detail: remoteAt(v.destination), mono: "value" },
                    (!v.hasUpstream && v.ahead == null) || (v.ahead != null && v.behind != null) ? { k: "row", id: "commits", label: "Commits", value: !v.hasUpstream && v.ahead == null ? "New branch" : counts(v.ahead ?? 0, v.behind ?? 0) } : undefined,
                    v.pr && { k: "row", id: "pr", label: `#${v.pr.number} ${v.pr.title}`, value: v.pr.state, do: ["open", { url: v.pr.url }] },
                ] },
                { rows: [
                    v.protected && { k: "toggle", id: "sure", label: "Push to this protected branch", on: confirmed(), off: busy(), do: [action("sure")] },
                    v.prError ? { k: "note", id: "prerror", tone: "warning", label: `PR state unavailable: ${v.prError}` } : undefined, blocked() ? { k: "note", id: "blocked", tone: "warning", label: blocked() } : undefined,
                    error()?.text ? { k: "note", id: "error", tone: "danger", label: error()!.text } : undefined, error()?.raw ? { k: "code", id: "raw", value: error()!.raw } : undefined,
                    !v.gh && { k: "note", id: "gh", label: v.ghSignedOut ? "Pull requests need GitHub." : "Pull requests need the GitHub CLI." }, v.ghSignedOut && { k: "button", id: "signin", label: "Sign in to GitHub", off: busy(), do: [action("signIn")], closes: true }, !v.gh && v.compareUrl && { k: "button", id: "compare", label: "Compare on GitHub", do: ["open", { url: v.compareUrl }] },
                ] },
                prs() && { title: "Pull request", foot: genError(), rows: [
                    { k: "field", id: "title", value: title(), ack: titleAck(), off: busy(), placeholder: "Title", draft: true, do: [action("title")] }, { k: "field", id: "body", value: body(), ack: bodyAck(), off: busy(), placeholder: "Description", lines: 6, draft: true, do: [action("body")] },
                    { k: "button", id: "generate", icon: "sparkles", label: generating() ? "Generating…" : "Generate", busy: generating(), off: busy(), do: [action("generate")] },
                    drafted() && { k: "button", id: "undo", label: "Undo", icon: "arrow.uturn.backward", off: busy() || generating(), do: [action("undo")] },
                ] },
                prs() && { rows: [{ k: "field", id: "base", label: "Base branch", mono: true, value: base(), off: busy(), placeholder: v.base ?? "main", draft: true, do: [action("base")] }, { k: "toggle", id: "draft", label: "Draft", on: draft(), off: busy(), do: [action("draft")] }] },
            ],
            buttons: [
                prs() && { k: "button", id: "pr", label: "Open pull request", tone: "accent", busy: pending() === "pr", off: !form.canPublish("pr"), do: [action("go"), { action: "pr" }] },
                { k: "button", id: "push", label: pending() === "push" ? "Pushing…" : "Push", tone: prs() ? undefined : "accent", busy: pending() === "push", off: !form.canPublish("push"), do: [action("go"), { action: "push" }] },
            ],
        };
    };
});

/** The branches of a session's folder (or Home's), or its open pull requests. */
type GitPage = { kind?: "branch" | "pr"; cwd?: string; id?: string; query?: string };
let nextGit = 0;
page<GitPage>("git", (p) => {
    // A session can take longer to open than its toolbar. Never fall back to Home's checkout.
    // Adopting another session bumps handleFor too. Keep the picker and any ongoing
    // checkout alive as long as this session's folder is unchanged.
    const home = p.cwd ?? app.homeCwd;
    const folder = createMemo(() => p.id ? handleFor(p.id)?.view.state.cwd : home);
    const ready = createMemo(on(folder, (cwd) => cwd && gitPage({ ...p, cwd })));
    return () => {
        const render = ready();
        if (render) return render();
        const error = !p.id ? "Choose a project folder first" : wasDeleted(p.id) ? "That session was deleted." : app.opening?.id === p.id ? app.opening.error : undefined;
        return { title: "Git", error, loading: !error, sections: [] };
    };
});

function gitPage(p: GitPage & { cwd: string }): () => Page {
    const seq = ++nextGit;
    const action = (name: string) => `git.${name}:${seq}`;
    const [kind, setKind] = createSignal(p.kind ?? "branch");
    const [q, setQ] = createSignal(p.query ?? "");
    const where = { cwd: p.cwd, ...(p.id ? { sessionId: p.id } : {}) };
    const form = createBranchActions(where, {
        list: () => void list.again(),
        sync: (value) => value ? sync.set(value) : void sync.again(),
        home: homeAgain,
    });
    const { busy, note } = form;
    const sync = asked(form.readSync);
    const list = asked(form.readBranches);
    const mine = form.branchPull(() => sync.get()?.branch);
    const prs = asked(() => kind() === "pr" ? form.readPrs() : undefined);
    createEffect(on(kind, () => void prs.again(), { defer: true }));
    const failure = () => note() ?? (kind() === "pr" && !prs.busy() ? prs.get()?.error : undefined);
    act({
        [action("kind")]: (x) => { form.edit(); setKind(x.value); },
        [action("q")]: (x) => { form.edit(); setQ(x.text); },
        [action("fetch")]: form.fetchNow,
        [action("pull")]: form.pull,
        [action("switch")]: (x) => form.switchTo(x.branch, x.remote),
        [action("create")]: (x) => form.create(x.name),
        [action("worktree")]: (x) => form.worktree(x.path, x.session),
        [action("pr")]: (x) => form.start(x.ref),
        [action("trust")]: (x) => form.trust({ folder: x.folder, attempt: x.attempt }),
        [action("signIn")]: () => form.signIn(failure(), prs.again),
    });
    const searchBranches = branchSearch(list.get, p.id, form.at);
    const branches = createMemo((): PageRow[] => {
        const matches = searchBranches(q());
        if (!matches) return [];
        const { query, pr, suggested, from, create } = matches;
        const out: PageRow[] = [];
        const open = !query ? mine() : undefined;
        if (open) out.push({ k: "row", id: "openpr", icon: "git.request", label: `Pull request #${open.number}`, detail: open.title, do: ["open", { url: open.url }] });
        if (suggested) out.push({ k: "row", id: "suggest", icon: "plus", label: `Create branch ${suggested}`, detail: from, do: [action("create"), { name: suggested }] });
        if (pr !== undefined) out.push({ k: "row", id: "pr", busy: busy() === query, icon: "git.request", label: `Work on pull request #${pr}`, detail: "In a new worktree", do: [action("pr"), { ref: query }] });
        for (const row of matches.rows) {
            const b = row.branch;
            if (row.kind === "worktree") {
                out.push({ k: "row", id: `w:${b.name}`, icon: "folder", mono: true, label: b.name, detail: short(row.path), value: row.session ? "Open" : "New session", do: [action("worktree"), { path: row.path, session: row.session?.id }] });
            } else if (row.kind === "remote") {
                out.push({ k: "row", id: `r:${b.name}`, icon: "cloud", mono: true, label: b.name, value: b.at ? ago(b.at) : undefined, do: [action("switch"), { branch: b.name, remote: true }] });
            } else {
                const current = row.kind === "current";
                out.push({ k: "row", id: `l:${b.name}`, icon: "git.branch", mono: true, label: b.name, on: current, detail: current ? undefined : b.worktree ? `Folder missing · ${short(b.worktree)}` : b.upstream, value: b.at ? ago(b.at) : undefined, do: current ? undefined : [action("switch"), { branch: b.name }] });
            }
        }
        if (create) out.push({ k: "row", id: "create", icon: "plus", label: `Create branch ${create}`, detail: from, do: [action("create"), { name: create }] });
        return out;
    });
    return () => {
        const pr = kind() === "pr";
        const s = failure();
        const tabs: PageRow = { k: "pick", id: "kind", off: !!busy(), value: kind(), options: [{ id: "branch", label: "Branches" }, { id: "pr", label: "Pull requests" }], do: [action("kind")] };
        const said: PageRow[] = [];
        if (s) {
            said.push({ k: "note", id: "note", label: s.text, tone: s.level === "error" ? "danger" : s.level === "warn" ? "warning" : undefined });
            if (s.trust) said.push({ k: "button", id: "trust", label: "Trust and continue", do: [action("trust"), s.trust] });
            if (s.signIn && form.signInSession) said.push({ k: "button", id: "signin", label: "Sign in to GitHub", off: !!busy(), do: [action("signIn")] });
        }
        const search = { text: q(), placeholder: pr ? "Number, URL or title" : "Find or create a branch", do: [action("q")] as [string] };
        if (pr) {
            const query = q().trim();
            const found = pullRequestRows(prs.get()?.data, query);
            return {
                title: "Pull requests", search, loading: !prs.get() && prs.busy(), error: prs.error(), empty: query ? "No match. Enter a number or URL." : "No open pull requests.",
                sections: [{ rows: [tabs, ...said] }, { title: found[0]?.unlisted ? undefined : prs.get()?.data?.repo, rows: [
                    ...found.map((r): PageRow => ({ k: "row", id: r.key, label: r.label, detail: r.desc, value: r.end, busy: busy() === r.ref, do: [action("pr"), { ref: r.ref }] })),
                ] }],
            };
        }
        const y = sync.get();
        return {
            title: "Branches", sub: y?.branch, search, loading: !list.get() && !list.error(), error: list.error(),
            sections: [
                { rows: [tabs, y?.upstream ? { k: "note", id: "sync", label: y.gone ? `${y.upstream} was deleted` : syncWords(y) } : undefined, ...said, ...(y?.upstream ? [] : branches())] },
                Boolean(y?.upstream) && { rows: [{ k: "button", id: "fetch", label: busy() === "fetch" ? "Fetching…" : "Fetch", busy: busy() === "fetch", do: [action("fetch")] }, !y!.gone && { k: "button", id: "pull", label: busy() === "pull" ? "Pulling…" : "Pull", busy: busy() === "pull", do: [action("pull")] }] },
                Boolean(y?.upstream) && { rows: branches() },
            ],
        };
    };
}
export { untrack };
