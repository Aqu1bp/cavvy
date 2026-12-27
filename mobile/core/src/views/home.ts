// A new session: where it runs, on what, and the folder's questions, as Home has them (gui/src/components/Home.tsx).
// The phone has no projects of its own, so it's always on one of the user's machines.

import { createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import type { ProjectInfo } from "@shared/protocol";
import { ago, basename } from "../../../../gui/src/lib/format";
import { branchName, recentProjects } from "../../../../gui/src/lib/home-project";
import { findStart, startRows, type UsualStart } from "../../../../gui/src/lib/start-rows";
import { findWorktrees, worktreeRows } from "../../../../gui/src/lib/worktree-rows";
import { composerStorage } from "../../../../gui/src/lib/drafts";
import { asksForSetup, setupNote, setupTabLabel } from "../../../../gui/src/lib/setup";
import { openProject, trustAndContinue } from "../../../../gui/src/state/actions";
import { app, homeDraftKey, homeKey, homeMaking, homeOn, homeOwnOffered, homeOwnWorktree, homeProject, homeProjects, homeSettings, homeShownMode, modelsFor, pickStart, providersFor, rpcFor, setHomeDirect, setHomeInspected, startPicked, toast, trustRequest } from "../../../../gui/src/state/app";
import { inspect } from "../../../../gui/src/state/home-ahead";
import { serverTouched } from "../../../../gui/src/state/servers";
import { comparison } from "../../../../gui/src/state/comparison";
import { defaultRef } from "../../../../gui/src/lib/model-catalog";
import { compareLabel, compareOption } from "../../../../gui/src/lib/comparison";
import { terminalActions } from "../../../../gui/src/state/ui";
import { errorOf, type FormError } from "../../../../gui/src/components/WorktreeDialogs";
import { act } from "../act";
import { going, trusting } from "../composer";
import { asked, page, type PageRow } from "../page";
import { homeIn, short } from "../paths";
import { view } from "../view";
import { touched } from "./providers";
import { modelView, modeView } from "./session";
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

/** What a worktree made for the next chat starts from with no branch picked (WorktreePicker.tsx usual). */
const usualStart = (p: ProjectInfo): UsualStart =>
    p.worktreeFrom ? { name: p.worktreeFrom, note: "Default", is: `refs/remotes/${p.worktreeFrom}` }
    : p.branch ? { name: p.branch, note: "Current branch", is: `refs/heads/${p.branch}` }
    : { name: "Current commit", note: "" };
/** What it starts from, as it stands. None: it isn't one of its own, or its server is too old to be told. */
const startName = (p: ProjectInfo | undefined) => {
    if (!p?.project || !homeOwnWorktree()) return undefined;
    const picked = startPicked(app.homeCwd, homeOn());
    return picked ? branchName(picked) : p.branch || p.worktreeFrom ? usualStart(p).name : "the current commit";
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
                    setHomeInspected({ key, own: Boolean(i.ownWorktree), from: i.worktreeFrom, mode: i.startMode, project: i.project });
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
        const settings = homeSettings();
        const models = modelsFor(undefined);
        const picks = comparison.picks();
        const none = Boolean(here && a && models.length && !models.some((g) => g.models.length));
        const trust = !here || (a && answered() === homeKey(a.cwd, a.on)) ? undefined : p?.needsTrust?.length ? { files: p.needsTrust } : p?.askTrust && !none ? {} : undefined;
        return {
            on: machine, going: !here || undefined, name: nameOn(machine), machines: machineRows().map((m) => ({ key: m.key, name: m.name, kind: m.kind, up: m.up, note: m.note })),
            cwd: a?.cwd, project: a && basename(homeProject() || a.cwd), folder: a && short(a.cwd), error: here ? i?.error : undefined, git: (a && git) || undefined, asking: !i || undefined, branch: p?.branch,
            own: homeOwnWorktree() || undefined, start: startName(p), ownOffered: homeOwnOffered() || undefined, making: homeMaking() || undefined, trust,
            projects: recentProjects(homeProjects()).map((x) => ({ path: x.path, name: x.name, folder: short(x.path), on: x.path === homeProject() || undefined })),
            model: { ...modelView(undefined, undefined, defaultRef(settings, models), settings.effort), fast: settings.fastMode || undefined }, mode: homeShownMode() ? modeView(homeShownMode()!, Boolean(settings.allowBypass)) : modeView(settings.defaultMode ?? "acceptEdits", Boolean(settings.allowBypass)),
            connect: none ? providersFor(undefined).filter((x) => x.agentCli?.installed && !x.configured).map((x) => ({ id: x.id, name: x.name, plan: x.agentCli!.plan })) : undefined,
            several: picks && compareLabel(picks), compareBlocked: picks && comparison.problem(homeComparison()),
        };
    };
});

/** What was said in Claude Code or Codex in this folder, to carry on here. */
page("cli-sessions", () => {
    const cwd = app.homeCwd!;
    const where = homeOn();
    const list = asked(() => rpcFor(undefined).call("cliSessions.list", { cwd }));
    // A CLI turned on or off on a page over this one, or a sign-in there that turned it on a moment later: asked again.
    const ready = createMemo(() => providersFor(undefined).flatMap((x) => (x.configured ? [x.id] : [])).join());
    createEffect(on([touched, serverTouched, ready], () => void list.again(), { defer: true }));
    const source = (id: string) => list.get()?.sources.find((x) => x.source === id);
    return () => {
        // Ones already in Cavvy aren't offered: they're in the list.
        const fresh = (list.get()?.sessions ?? []).filter((s) => !s.cavvyId).sort((a, b) => b.updatedAt - a.updatedAt);
        const older = (list.get()?.sources ?? []).reduce((n, s) => n + s.more, 0);
        return {
            title: "Continue from a terminal", sub: basename(cwd), loading: !list.get() && !list.error(), error: list.error(), empty: "No terminal sessions in this folder.", refresh: undefined,
            sections: [{
                foot: older ? `${older} older ${older === 1 ? "session" : "sessions"} not shown` : undefined,
                rows: fresh.map((s): PageRow => {
                    const row = { k: "row" as const, id: `${s.source}:${s.id}`, provider: s.source, label: s.title, value: ago(s.updatedAt) };
                    return source(s.source)?.enabled ? { ...row, detail: s.recent ? "May still be open in a terminal" : undefined, do: ["home.continue", { cwd, session: s }], closes: true } : { ...row, detail: `Turn on ${source(s.source)?.name ?? s.source}`, go: ["providers", { key: where }] };
                }),
            }],
        };
    };
});

// ---- where in the repository

/** More than this many worktrees: a search over them. */
const FEW = 8;
page("worktrees", () => {
    const cwd = app.homeCwd!;
    const where = homeOn();
    const list = asked(() => rpcFor(undefined).call("projects.worktrees", { path: cwd }));
    const [q, setQ] = createSignal("");
    act({ "worktrees.find": (p) => void setQ(p.text) });
    // Ordered as they're listed: a session working meanwhile doesn't move one from under the finger.
    const rows = createMemo(on(list.get, (l) => worktreeRows(l ?? [], [...app.sessions, ...app.archived].filter((s) => s.machine === where), homeIn(cwd))));
    return () => {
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
                        more: w.managed && main ? [{ label: "Remove worktree…", tone: "danger", do: ["go", { page: "remove-worktree", cwd, main: main.path, path: w.path, branch: w.branch }] }] : undefined,
                    })),
                },
                Boolean(main) && !q().trim() && { rows: [{ k: "row", id: "new", icon: "plus", label: "New worktree…", go: ["new-worktree", { cwd, main: main!.path, base: now?.branch || now?.head || "", on: where }] }] },
            ],
        };
    };
});

/** The branch the next chat's own worktree starts from. */
page("start-from", () => {
    const cwd = app.homeCwd!;
    const where = homeOn();
    const key = homeKey(cwd, where);
    const list = asked(() => rpcFor(undefined).call("git.branches", { cwd }));
    const [q, setQ] = createSignal("");
    act({ "start.find": (p) => void setQ(p.text) });
    // Switched in a terminal since the folder was looked at: what's shown of it is asked for again.
    createEffect(on(list.get, (l) => l && info()?.key === key && info()!.info && l.current !== info()!.info!.branch && homeAgain(), { defer: true }));
    return () => {
        const p = info()?.key === key ? info()!.info : undefined;
        const picked = startPicked(cwd, where);
        return {
            title: "Starts from", error: list.error(), loading: !p || (!list.get() && !list.error()), empty: "No branches match.",
            search: { text: q(), placeholder: "Search branches", do: ["start.find"] },
            sections: [{ rows: p ? findStart(startRows(list.get(), usualStart(p)), q()).map((r): PageRow => ({ k: "row", id: r.ref ?? "usual", label: r.name, mono: true, value: r.note || undefined, on: r.ref === picked, do: ["home.start", { cwd, on: where, ref: r.ref }], closes: true })) : [] }],
        };
    };
});

page<{ cwd: string; main: string; base: string; on?: string }>("new-worktree", (r) => {
    const link = rpcFor(undefined);
    const [branch, setBranch] = createSignal("");
    const [base, setBase] = createSignal(r.base);
    const [folder, setFolder] = createSignal<string>();
    const [error, setError] = createSignal<FormError>();
    const [busy, setBusy] = createSignal(false);
    const [skip, setSkip] = createSignal(false);
    const [suggesting, setSuggesting] = createSignal(false);
    const setup = asked(() => link.call("scripts.setupInfo", { cwd: r.main }));
    const note = () => setupNote(setup.get(), setup.error());
    const about = () => composerStorage.draft(homeDraftKey()).trim() || branch().trim();
    const create = async (trust?: string) => {
        if (busy()) return;
        const n = note();
        const b = branch().trim();
        if (!b) return void setError({ field: "branch", message: "Enter a branch name." } as FormError);
        setError(undefined);
        setBusy(true);
        try {
            if (trust) await link.call("projects.trust", { path: trust, trust: true });
            const run = asksForSetup(n, skip()) && n.kind === "runs" ? { id: n.script.id, command: n.script.command } : undefined;
            const made = await link.call("projects.createWorktree", { path: r.cwd, branch: b, base: base().trim() || undefined, folder: folder()?.trim() || b.replaceAll("/", "-"), ...(run ? { setup: true, setupScript: run } : {}) });
            toast(made.setupError ? `Created worktree ${made.branch}; setup script didn't run` : `Created worktree ${made.branch}`, made.setupError ? "warn" : "success");
            if (homeOn() === r.on) await workIn(made.path);
            if (made.setup) terminalActions.runScript?.(made.path, made.setup.script, { ticket: made.setup.ticket, label: setupTabLabel(made.path), command: made.setup.script.command });
            return { close: 2 };
        } catch (e) {
            setError(errorOf(e));
        } finally {
            setBusy(false);
        }
    };
    act({
        "new-worktree.branch": (p) => (setBranch(p.text), setError(undefined)),
        "new-worktree.base": (p) => void setBase(p.text),
        "new-worktree.folder": (p) => void setFolder(p.text || undefined),
        "new-worktree.skip": (p) => void setSkip(!p.on),
        "new-worktree.create": () => create(),
        "new-worktree.trust": () => create(error()?.folder ?? r.cwd),
        "new-worktree.trustScripts": () => link.call("projects.trust", { path: r.main, trust: true }).then(() => setup.again()),
        async "new-worktree.suggest"() {
            if (!about() || suggesting()) return;
            setSuggesting(true);
            try {
                setBranch((await link.call("projects.suggestBranch", { path: r.cwd, text: about() })).branch);
                setError(undefined);
            } catch (e) {
                setError({ field: "branch", message: (e as Error).message.split("\n")[0]!.slice(0, 200) } as FormError);
            } finally {
                setSuggesting(false);
            }
        },
    });
    return () => {
        const n = note();
        const e = error();
        const at = (f: string) => (e?.field === f ? e.message : undefined);
        return {
            title: "New worktree",
            sections: [
                {
                    title: "Branch name", foot: at("branch"),
                    rows: [
                        { k: "field", id: "branch", mono: true, value: branch(), placeholder: "feature/my-change", draft: true, tone: at("branch") ? "danger" : undefined, do: ["new-worktree.branch"] },
                        Boolean(about()) && { k: "button", id: "suggest", label: suggesting() ? "Suggesting…" : "Suggest a name", busy: suggesting(), do: ["new-worktree.suggest"] },
                    ],
                },
                { title: "Starts from", foot: at("base"), rows: [{ k: "field", id: "base", mono: true, value: base(), placeholder: "HEAD", draft: true, tone: at("base") ? "danger" : undefined, do: ["new-worktree.base"] }] },
                { title: "Folder", foot: at("location"), rows: [{ k: "field", id: "folder", mono: true, value: folder() ?? branch().trim().replaceAll("/", "-"), placeholder: "folder", draft: true, tone: at("location") ? "danger" : undefined, do: ["new-worktree.folder"] }] },
                n.kind === "runs" && { title: "Setup script", rows: [{ k: "toggle", id: "setup", label: `Run ${n.script.name}`, on: !skip(), do: ["new-worktree.skip"] }, { k: "code", id: "cmd", label: "Command", value: n.script.command }] },
                n.kind === "untrusted" && { rows: [{ k: "note", id: "untrusted", tone: "warning", label: `Not trusted, so ${n.script.name} won't run.` }, { k: "button", id: "trust", label: "Trust this repository", do: ["new-worktree.trustScripts"] }] },
                n.kind === "error" && { rows: [{ k: "note", id: "unread", tone: "warning", label: `Couldn't read the project scripts: no setup script runs. ${n.message}` }] },
                Boolean(at("general")) && { rows: [{ k: "note", id: "error", tone: "danger", label: e!.message }] },
            ],
            buttons: [e?.code === "needs_trust" ? { k: "button", id: "create", label: "Trust and create", tone: "accent", busy: busy(), do: ["new-worktree.trust"] } : { k: "button", id: "create", label: busy() ? "Checking out files…" : "Create", tone: "accent", busy: busy(), off: !branch().trim() || n.kind === "loading", do: ["new-worktree.create"] }],
        };
    };
});

page<{ cwd: string; main: string; path: string; branch?: string }>("remove-worktree", (r) => {
    const link = rpcFor(undefined);
    const [busy, setBusy] = createSignal(false);
    const [error, setError] = createSignal<FormError>();
    const [ignored, setIgnored] = createSignal<{ names: string[]; total: number; confirm: string }>();
    act({
        async "remove-worktree.go"(p) {
            if (busy()) return;
            setBusy(true);
            setError(undefined);
            try {
                if (p.trust) await link.call("projects.trust", { path: p.trust, trust: true });
                const out = await link.call("projects.removeWorktree", { path: r.main, worktree: r.path, ...(ignored() ? { deleteIgnored: ignored()!.confirm } : {}) });
                if (!out.removed) return void setIgnored({ names: out.ignored, total: out.total, confirm: out.confirm });
                toast("Worktree removed", "success");
                if (app.homeCwd === r.path) await openProject(r.main, true);
                return { close: 1 };
            } catch (e) {
                setError(errorOf(e));
            } finally {
                setBusy(false);
            }
        },
    });
    return () => ({
        title: "Remove this worktree?", sub: short(r.path),
        sections: [
            { rows: [{ k: "note", id: "text", label: r.branch ? `Its branch ${r.branch} is kept.` : "Its commits are kept." }] },
            ignoredFiles(ignored()),
            Boolean(error()) && { rows: [{ k: "note", id: "error", tone: "danger", label: error()!.message }] },
        ],
        buttons: [error()?.code === "needs_trust" ? { k: "button", id: "trust", label: "Trust and remove", tone: "danger", busy: busy(), do: ["remove-worktree.go", { trust: error()!.folder ?? r.path }] } : { k: "button", id: "go", label: ignored() ? "Delete them and remove" : "Remove worktree", tone: "danger", busy: busy(), do: ["remove-worktree.go"] }],
    });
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
    "home.start": (p) => pickStart(p.cwd, p.on, p.ref),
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
    /** A terminal conversation is brought in on the machine it's on, then opened as any of its sessions is. */
    async "home.continue"(p) {
        const { activate, restoredFrom } = await import("../../../../gui/src/state/app");
        const s = p.session;
        const on = homeOn()!;
        if (s.cavvyId) return restoredFrom(s.cavvyId, on), activate(s.cavvyId), { open: s.cavvyId };
        const made = await rpcFor(undefined).call("cliSessions.import", { cwd: p.cwd, source: s.source, id: s.id });
        // Its machine may not have listed it yet.
        restoredFrom(made.state.id, on);
        await activate(made.state.id);
        return { open: made.state.id };
    },
});
