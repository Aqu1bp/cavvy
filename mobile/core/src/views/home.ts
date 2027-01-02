// A new session: where it runs, on what, and the folder's questions, as Home has them (gui/src/components/Home.tsx).
// The phone has no projects of its own, so it's always on one of the user's machines.

import { batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import type { ProjectInfo } from "@shared/protocol";
import { cliKey, terminalList } from "../../../../gui/src/lib/cli-sessions";
import { ago } from "../../../../gui/src/lib/format";
import { branchName, NO_PROJECT, recentProjects, usualStart } from "../../../../gui/src/lib/home-project";
import { findStart, startRows } from "../../../../gui/src/lib/start-rows";
import { findWorktrees, worktreeRows } from "../../../../gui/src/lib/worktree-rows";
import { composerStorage } from "../../../../gui/src/lib/drafts";
import { continueCliSession, openProject, trustAndContinue } from "../../../../gui/src/state/actions";
import { app, homeDraftKey, homeKey, homeMaking, homeOn, homeOwnOffered, homeOwnWorktree, homeProject, homeProjects, homeSettings, homeShownMode, isNoProject, modelsFor, pickStart, providersFor, rememberHomeInspection, rpcFor, setHomeDirect, startPicked, toast, trustRequest } from "../../../../gui/src/state/app";
import { inspect } from "../../../../gui/src/state/home-ahead";
import { serverTouched } from "../../../../gui/src/state/servers";
import { comparison } from "../../../../gui/src/state/comparison";
import { defaultRef } from "../../../../gui/src/lib/model-catalog";
import { compareLabel, compareOption } from "../../../../gui/src/lib/comparison";
import { createWorktreeForm, createWorktreeRemoval } from "../../../../gui/src/lib/worktree-form";
import { worktreeHome } from "../../../../gui/src/state/worktree-home";
import { act, formActions } from "../act";
import { going, trusting } from "../composer";
import { asked, page, type PageRow } from "../page";
import { askClone, cloning } from "../clone";
import { homeIn, short } from "../paths";
import { keepNone, placeName } from "../places";
import { view } from "../view";
import { touched } from "./providers";
import { homeProvider, modelView, modeView } from "./session";
import { machineRows, nameOn } from "./sessions";

const [info, setInfo] = createSignal<{ key: string; info?: ProjectInfo; error?: string }>();
export function homeComparison() {
    const cwd = app.homeCwd;
    const result = cwd && info()?.key === homeKey(cwd, homeOn()) ? info() : undefined;
    return compareOption(cwd, result && Boolean(result.info?.git), result?.error ? "Couldn't check this folder" : undefined);
}
const [round, setRound] = createSignal(0);
/** The folder whose trust was answered, until it's been looked at again. */
const [answered, setAnswered] = createSignal<string>();
/** The folder asked about again: it was trusted, or went to another branch. */
export const homeAgain = () => setRound((n) => n + 1);

/** What it starts from, as it stands. None: it isn't one of its own, or its server is too old to be told. */
const startName = (p: ProjectInfo | undefined) => {
    if (!p?.project || !homeOwnWorktree()) return undefined;
    const picked = startPicked(app.homeCwd, homeOn());
    return picked ? branchName(picked) : p.branch || p.worktreeFrom ? usualStart(p.worktreeFrom, p.branch).name : "the current commit";
};

view("home", () => {
    const at = createMemo(() => (app.homeCwd && homeOn() !== undefined ? { cwd: app.homeCwd, on: homeOn()! } : undefined), undefined, { equals: (a, b) => a?.cwd === b?.cwd && a?.on === b?.on });
    // A folder picked already is inspected alongside its machine's settings. As those first
    // settings replace the phone's defaults, take the answer already on its way. A change of
    // branch, trust or a subsequent edit of the settings always asks anew.
    let initial: { key: string; round: number; trust: boolean; result: Promise<ProjectInfo> } | undefined;
    createEffect(
        on([at, round, () => Boolean(trustRequest()), () => homeSettings() === app.settings, () => homeSettings().defaultMode, () => homeSettings().allowBypass], ([a, revision, trust, waiting]) => {
            const pending = initial;
            initial = undefined;
            if (!a) return;
            let live = true;
            onCleanup(() => (live = false));
            const key = homeKey(a.cwd, a.on);
            const result = pending?.key === key && pending.round === revision && pending.trust === trust ? pending.result : inspect(rpcFor(undefined), a.on, a.cwd);
            if (waiting) initial = { key, round: revision, trust, result };
            result.then(
                (i) => {
                    if (!live) return;
                    setInfo({ key, info: i });
                    if (!trusting.on) setAnswered();
                    rememberHomeInspection(key, i);
                    keepNone(a.on, a.cwd, Boolean(i.none));
                },
                (e: Error) => live && (setInfo({ key, error: e.message }), setAnswered()),
            );
        }),
    );
    let git = true;
    return () => {
        const a = at();
        // On a machine nothing was opened on yet, it's a folder that's to be picked.
        const machine = going() ?? a?.on ?? homeOn();
        const i = a && info()?.key === homeKey(a.cwd, a.on) ? info() : undefined;
        // What's asked or offered is about a machine that has answered.
        const here = going() === undefined;
        const p = i?.info;
        // Until the folder has been looked at, the line for its worktree keeps the place the last one had.
        if (i) git = Boolean(p?.git);
        const noProject = a && isNoProject(a.cwd);
        const settings = homeSettings();
        const models = modelsFor(undefined);
        const picks = comparison.picks();
        const none = Boolean(here && a && models.length && !models.some((g) => g.models.length));
        const trust = !here || noProject || (a && answered() === homeKey(a.cwd, a.on)) ? undefined : p?.needsTrust?.length ? { files: p.needsTrust } : p?.askTrust && !none ? {} : undefined;
        return {
            on: machine, going: !here || undefined, name: nameOn(machine), machines: machineRows().map((m) => ({ key: m.key, name: m.name, kind: m.kind, up: m.up, note: m.note })),
            cwd: a?.cwd, project: a && (noProject ? NO_PROJECT : placeName(a.on, homeProject() || a.cwd)), none: noProject || undefined, folder: a && short(a.cwd), error: here ? i?.error : undefined, git: (a && git && !noProject) || undefined, asking: !i || undefined, branch: p?.branch,
            own: homeOwnWorktree() || undefined, start: startName(p), ownOffered: homeOwnOffered() || undefined, making: homeMaking() || undefined, trust,
            projects: recentProjects(homeProjects()).map((x) => ({ path: x.path, name: x.name, folder: short(x.path), on: x.path === homeProject() || undefined })),
            model: { ...modelView(undefined, undefined, defaultRef(settings, models), settings.effort), fast: settings.fastMode || undefined }, mode: modeView(homeShownMode() ?? settings.defaultMode ?? "acceptEdits", Boolean(settings.allowBypass), homeProvider()),
            connect: none ? providersFor(undefined).filter((x) => x.agentCli?.installed && !x.configured).map((x) => ({ id: x.id, name: x.name, plan: x.agentCli!.plan })) : undefined,
            several: picks && compareLabel(picks), compareBlocked: picks && comparison.problem(homeComparison()),
        };
    };
});

/** What was said in Claude Code or Codex in this folder, to carry on here. */
page("cli-sessions", () => {
    const take = formActions()("home.continue");
    let revision = 0, live = true;
    onCleanup(() => (live = false));
    // A folder name alone doesn't identify the machine. A change of either
    // also leaves the first machine's pending import and error with its page.
    const where = createMemo(homeOn);
    const link = createMemo(() => rpcFor(undefined));
    const picker = createMemo(on([() => app.homeCwd, where, link], ([cwd, machine, server]) => {
        if (!cwd || machine === undefined) return;
        const list = asked(() => server.call("cliSessions.list", { cwd }));
        const [busy, setBusy] = createSignal<string>();
        const [error, setError] = createSignal<string>();
        return { cwd, where: machine, list, revision: ++revision, busy, setBusy, error, setError };
    }));
    const menu = createMemo(() => terminalList(picker()?.list.get()));
    const enabled = (source: string) => menu().enabled(source, providersFor(undefined));
    // Settings can change while open over the list.
    const ready = createMemo(() => providersFor(undefined).flatMap((x) => x.configured ? [x.id] : []).join());
    createEffect(on([touched, serverTouched, ready], () => void picker()?.list.again(), { defer: true }));
    act({
        async [take](p) {
            const at = picker();
            if (!at || at.revision !== p.revision || at.busy()) return;
            const s = menu().sessions.find((s) => cliKey(s) === p.key);
            if (!s || !enabled(s.source)) return;
            const current = () => live && picker() === at;
            at.setBusy(p.key);
            at.setError();
            try {
                const id = await continueCliSession(at.cwd, s, current);
                if (live && id && app.activeId === id) return { open: id };
            } catch (e) {
                const message = (e as Error)?.message ?? String(e);
                if (!current()) return void toast(message, "error");
                at.setError(message);
                void at.list.again();
            } finally {
                at.setBusy();
            }
        },
    });
    return () => {
        const at = picker();
        if (!at) return;
        return {
            title: "Continue from a terminal", sub: placeName(at.where, at.cwd), loading: !at.list.get() && !at.list.error(), error: at.error() || at.list.error(), empty: "No terminal sessions in this folder.",
            sections: [{
                foot: menu().foot,
                rows: menu().sessions.map((s): PageRow => {
                    const key = cliKey(s);
                    const row = { k: "row" as const, id: key, provider: s.source, label: s.title, value: ago(s.updatedAt), off: Boolean(at.busy()) };
                    return enabled(s.source)
                        ? { ...row, detail: s.recent ? "May still be open in a terminal" : undefined, busy: at.busy() === key, do: [take, { key, revision: at.revision }] }
                        : { ...row, detail: `Turn on ${menu().name(s.source)}`, go: ["providers", { key: at.where }] };
                }),
            }],
        };
    };
});

// ---- CloneDialog
page<{ seq: number }>("clone", () => {
    const c = cloning();
    if (!c) return () => undefined;
    const { url, setUrl, goes, there, failed, step, cancelling, cancel } = c.form;
    const action = formActions();
    act({
        [action("clone.url")]: (p) => setUrl(p.text),
        [action("clone.change")]: () => c.change(),
        // Not waited for: it can take minutes.
        [action("clone.start")]: () => void c.start(),
        [action("clone.cancel")]: () => cancel(),
        [action("clone.copy")]: () => void c.start(there()?.copy),
        [action("clone.open")]: () => { const at = there(); if (at) return c.open(at.folder); },
    });
    return () => {
        if (cloning() !== c) return undefined;
        const s = step(), e = failed(), at = there(), to = goes(), off = Boolean(s);
        const words = cancelling() ? "Cancelling…" : `${s?.step ?? "Cloning"}…`, percent = cancelling() ? undefined : s?.percent;
        return {
            title: "Clone a repository", sub: nameOn(c.on),
            sections: [
                { rows: [
                    { k: "field", id: "url", label: "Git URL", mono: true, value: url(), placeholder: "https://github.com/owner/repo", draft: true, off, tone: e ? "danger" : undefined, do: [action("clone.url")] },
                    Boolean(e) && { k: "note", id: "error", tone: "danger", label: e!.message },
                    Boolean(at) && { k: "note", id: "there", label: at!.message },
                ] },
                Boolean(to) && { rows: [{ k: "row", id: "to", icon: "folder", ...(at ? { label: "Clone somewhere else" } : { label: "Goes in", detail: to!.shown ?? short(to!.path) }), value: "Change…", off, do: [action("clone.change")] }] },
                Boolean(s) && { rows: [percent === undefined ? { k: "wait", id: "step", label: words } : { k: "meter", id: "percent", label: words, value: `${percent}%`, pct: percent }] },
            ],
            buttons: [
                s ? { k: "button", id: "cancel", label: "Cancel", off: cancelling(), do: [action("clone.cancel")] }
                    : at ? { k: "button", id: "open", label: "Open it", tone: "accent", do: [action("clone.open")] }
                    : { k: "button", id: "clone", label: "Clone", tone: "accent", off: !url().trim(), do: [action("clone.start")] },
                Boolean(at?.copy) && { k: "button", id: "copy", label: `Clone as ${at!.copy}`, do: [action("clone.copy")] },
            ],
        };
    };
});
act({ "clone.ask": askClone });

// ---- where in the repository

/** More than this many worktrees: a search over them. */
const FEW = 8;
const [removedWorktree, setRemovedWorktree] = createSignal(0);
page("worktrees", () => {
    // The picker stays mounted under Remove. Read Home again afterwards,
    // including when removing its checkout moved Home to the main folder.
    const picker = createMemo(on(removedWorktree, () => {
        const cwd = app.homeCwd!, where = homeOn();
        const list = asked(() => rpcFor(undefined).call("projects.worktrees", { path: cwd }));
        return { cwd, where, list };
    }));
    const [q, setQ] = createSignal("");
    act({ "worktrees.find": (p) => void setQ(p.text) });
    // Ordered as they're listed: a session working meanwhile doesn't move one from under the finger.
    const rows = createMemo(on(() => picker().list.get(), (l) => {
        const { where, cwd } = picker();
        return worktreeRows(l ?? [], [...app.sessions, ...app.archived].filter((s) => s.machine === where), homeIn(cwd));
    }));
    return () => {
        const { cwd, where, list } = picker();
        const all = list.get() ?? [];
        const main = all.find((w) => w.main);
        const own = homeOwnWorktree();
        const now = all.find((w) => w.current);
        return {
            title: "Work in", loading: !list.get() && !list.error(), error: list.error(), empty: q().trim() ? "No worktrees match." : undefined,
            search: all.length > FEW ? { text: q(), placeholder: "Search worktrees", do: ["worktrees.find"] } : undefined,
            sections: [
                homeOwnOffered() && !q().trim() && { rows: [{ k: "row", id: "own", icon: "git.branch", label: "Own worktree", on: own, do: ["ownWorktree", { on: true }], closes: true }] },
                {
                    title: "Worktrees",
                    rows: findWorktrees(rows(), q()).map(({ w, ...r }): PageRow => ({
                        k: "row", id: w.path, label: r.name, mono: Boolean(w.branch), detail: r.problem ? [r.note, (w.exists && w.prunable) || w.locked].filter(Boolean).join(": ") : (r.note ?? r.where), on: w.current && !own, off: r.gone, do: ["home.workIn", { path: w.path }], closes: true,
                        more: w.managed && main ? [{ label: "Remove worktree…", tone: "danger", do: ["go", { page: "remove-worktree", cwd, on: where, main: main.path, path: w.path, branch: w.branch }] }] : undefined,
                    })),
                },
                Boolean(main) && !q().trim() && { rows: [{ k: "row", id: "new", icon: "plus", label: "New worktree…", go: ["new-worktree", { cwd, main: main!.path, base: now?.branch || now?.head || "", on: where }] }] },
            ],
        };
    };
});

let worktreePage = 0;

/** The branch the next chat's own worktree starts from. */
page("start-from", () => {
    const cwd = app.homeCwd!;
    const where = homeOn();
    const key = homeKey(cwd, where);
    const link = rpcFor(undefined);
    const { current } = worktreeHome(link, where, cwd);
    const list = asked(() => link.call("git.branches", { cwd }));
    const [q, setQ] = createSignal("");
    const seq = ++worktreePage, search = "start.find:" + seq, choose = "home.start:" + seq;
    act({
        [search]: (p) => void setQ(p.text),
        [choose]: (p) => { if (current()) pickStart(cwd, where, p.ref); },
    });
    const project = () => info()?.key === key ? info() : undefined;
    // Sort once per listing. Typing filters it, and changing the selection just moves the tick.
    const rows = createMemo(() => {
        const p = project()?.info;
        return p ? startRows(list.get(), usualStart(p.worktreeFrom, p.branch)) : [];
    });
    const found = createMemo(() => findStart(rows(), q()));
    // Switched in a terminal since the folder was looked at: what's shown of it is asked for again.
    createEffect(on(list.get, (l) => {
        const p = project()?.info;
        if (l && p && current() && l.current !== p.branch) homeAgain();
    }, { defer: true }));
    return () => {
        const p = project();
        const here = current();
        const error = here ? p?.error ?? list.error() : "This folder is no longer open";
        const picked = startPicked(cwd, where);
        return {
            title: "Starts from", error, loading: !error && (!p?.info || !list.get()), empty: "No branches match.",
            search: { text: q(), placeholder: "Search branches", do: [search] },
            sections: [{ rows: here ? found().map((r): PageRow => ({ k: "row", id: r.ref ?? "usual", label: r.name, mono: true, value: r.note || undefined, on: r.ref === picked, do: [choose, { ref: r.ref }], closes: true })) : [] }],
        };
    };
});

page<{ cwd: string; main: string; base: string; on?: string }>("new-worktree", (r) => {
    const link = rpcFor(undefined);
    const home = worktreeHome(link, r.on, r.cwd);
    const {
        branch, setBranch, base, setBase, setFolder, name, error, busy, submit, preview,
        about, suggesting, suggested, suggest, note, skipSetup, setSkipSetup, trusting, trustRepository,
    } = createWorktreeForm(link, r, () => composerStorage.draft(homeDraftKey()), home.current);
    const create = async (rev: number, trust?: string) => {
        // The button Swift drew belongs to that preview, even if another
        // script arrived while the tap was on its way to the core.
        if (preview() !== rev) return;
        const made = await submit(trust);
        if (!made) return;
        await home.created(made);
        return { close: 2 };
    };
    const seq = ++worktreePage;
    const action = (name: string) => "new-worktree." + name + ":" + seq;
    const [branchAck, ackBranch] = createSignal(0);
    const [folderAck, ackFolder] = createSignal(0);
    act({
        [action("branch")]: (p) => batch(() => { setBranch(p.text); ackBranch(p.edit ?? 0); }),
        [action("base")]: (p) => void setBase(p.text),
        [action("folder")]: (p) => batch(() => { setFolder(p.text || undefined); ackFolder(p.edit ?? 0); }),
        [action("skip")]: (p) => void setSkipSetup(!p.on),
        [action("create")]: (p) => create(p.rev),
        [action("trust")]: (p) => error()?.code === "needs_trust" && create(p.rev, error()?.folder ?? r.cwd),
        [action("trustScripts")]: (p) => preview() === p.rev && trustRepository(),
        [action("suggest")]: suggest,
    });
    return () => {
        const n = note();
        const rev = preview();
        const pending = n.kind === "loading" || trusting();
        const e = error();
        const at = (f: string) => (e?.field === f ? e.message : undefined);
        return {
            title: "New worktree",
            sections: [
                {
                    title: "Branch name", foot: at("branch") ?? suggested()?.error,
                    rows: [
                        { k: "field", id: "branch", mono: true, value: branch(), ack: branchAck(), placeholder: "feature/my-change", draft: true, tone: at("branch") ? "danger" : undefined, do: [action("branch")] },
                        Boolean(about()) && { k: "button", id: "suggest", label: suggesting() ? "Suggesting…" : "Suggest a name", busy: suggesting(), do: [action("suggest")] },
                    ],
                },
                { title: "Starts from", foot: at("base"), rows: [{ k: "field", id: "base", mono: true, value: base(), placeholder: "HEAD", draft: true, tone: at("base") ? "danger" : undefined, do: [action("base")] }] },
                { title: "Folder", foot: at("location"), rows: [{ k: "field", id: "folder", mono: true, value: name(), ack: folderAck(), placeholder: "folder", draft: true, tone: at("location") ? "danger" : undefined, do: [action("folder")] }] },
                n.kind === "runs" && { title: "Setup script", rows: [{ k: "toggle", id: "setup", label: `Run ${n.script.name}`, on: !skipSetup(), do: [action("skip")] }, { k: "code", id: "cmd", label: "Command", value: n.script.command }] },
                n.kind === "untrusted" && { rows: [{ k: "note", id: "untrusted", tone: "warning", label: `Not trusted, so ${n.script.name} won't run.` }, { k: "button", id: "trust", label: "Trust this repository", busy: trusting(), off: busy(), do: [action("trustScripts"), { rev }] }] },
                n.kind === "error" && { rows: [{ k: "note", id: "unread", tone: "warning", label: `Couldn't read the project scripts: no setup script runs. ${n.message}` }] },
                Boolean(at("general")) && { rows: [{ k: "note", id: "error", tone: "danger", label: e!.message }] },
            ],
            buttons: [e?.code === "needs_trust" ? { k: "button", id: "create", label: "Trust and create", tone: "accent", busy: busy(), off: pending, do: [action("trust"), { rev }] } : { k: "button", id: "create", label: busy() ? "Checking out files…" : "Create", tone: "accent", busy: busy(), off: !branch().trim() || pending, do: [action("create"), { rev }] }],
        };
    };
});

page<{ cwd: string; main: string; path: string; branch?: string; on?: string }>("remove-worktree", (r) => {
    const link = rpcFor(undefined);
    const home = worktreeHome(link, r.on, r.cwd);
    const { busy, error, ignored, choice, submit } = createWorktreeRemoval(link, r.main, r.path, home.current, "Remove worktree");
    const go = "remove-worktree.go:" + ++worktreePage;
    act({
        async [go](p) {
            if (!await submit(p.confirm, p.trust)) return;
            toast("Worktree removed", "success");
            await home.removed(r.path, r.main);
            setRemovedWorktree((n) => n + 1);
            return { close: 1 };
        },
    });
    return () => {
        const { confirm, trust, label } = choice();
        return {
            title: "Remove this worktree?", sub: short(r.path),
            sections: [
                { rows: [{ k: "note", id: "text", label: r.branch ? `Its branch ${r.branch} is kept.` : "Its commits are kept." }] },
                ignoredFiles(ignored()),
                Boolean(error()) && { rows: [{ k: "note", id: "error", tone: "danger", label: error()!.message }] },
            ],
            buttons: [{ k: "button", id: trust ? "trust" : "go", label: label, tone: "danger", busy: busy(), do: [go, { confirm, trust }] }],
        };
    };
});
export const ignoredFiles = (i: { names: string[]; total: number } | undefined) =>
    i && { title: "Deletes its ignored files", foot: i.total > i.names.length ? `and ${i.total - i.names.length} more` : undefined, rows: i.names.map((n): PageRow => ({ k: "row", id: n, label: n, mono: true })) };

async function workIn(path: string) {
    const at = homeOn();
    await openProject(path, true);
    if (app.homeCwd === path && homeOn() === at) setHomeDirect(homeKey(path, at));
}
act({
    "home.workIn": (p) => workIn(p.path),
    "home.again": homeAgain,
    async "home.trust"(p) {
        // Away at once: on a slow connection the answer takes a while to get there. Back if it doesn't.
        const cwd = app.homeCwd!, key = homeKey(cwd, homeOn()!);
        setAnswered(key);
        const sent = trustAndContinue(cwd, p.yes);
        const over = (trusting.on = sent.catch(() => undefined));
        try {
            await sent;
        } catch (e) {
            if (answered() === key) setAnswered();
            throw e;
        } finally {
            if (trusting.on === over) trusting.on = undefined;
        }
        homeAgain();
    },
});
