import { createSignal, onCleanup } from "solid-js";
import type { GitBranchList, GitPrWorktree, GitSyncInfo } from "@shared/protocol";
import { createBranchSearch } from "../lib/branches";
import { plural } from "../lib/format";
import { machine } from "../lib/platform";
import { RpcError } from "../lib/rpc";
import { watchPullRequest } from "./pull-request";
import { activate, app, createSession, handleFor, homeAt, homeFolderOf, homeKey, homeOn, linkedMachine, machineFor, machineOf, reportError, requestTrust, rowOf, rpc, setApp, setHomeDirect, toast, type HomeAt } from "./app";
import { newSession, openProject } from "./actions";
import { refreshGitChanges } from "./changes";
import { gitDialog, requestComposerFocus, setGitDialog } from "./ui";

/** Bumped after a fetch, pull, switch or new branch: every chip reads its counts again. */
const [gitRevision, setMoved] = createSignal(0);
export { gitRevision };
export const refreshBranchCounts = () => setMoved((n) => n + 1);
export const afterGit = () => {
    refreshBranchCounts();
    refreshGitChanges();
};

/**
 * The machine the dialog's folder is on, as it was when the dialog opened: the session's (another machine's, opened
 * here), else Home's. `link` takes its calls; a pull request's session is made there too.
 */
function folderAt(sessionId: string | undefined): HomeAt & { link: typeof rpc } {
    const home = homeAt();
    const at = sessionId === undefined ? home : { ...home, there: linkedMachine(sessionId) };
    return { ...at, link: at.there?.link ?? rpc };
}

function branchMachine(id: string | undefined, at: HomeAt) {
    // On a server, the window's own Home is on that server. An explicit
    // empty machine name still means this computer.
    return id ? machineOf(id) : at.there?.on ?? machine;
}

export function branchSearch(list: () => GitBranchList | undefined, id: string | undefined, at: HomeAt) {
    return createBranchSearch(list, () => app.sessions, branchMachine(id, at));
}

/** The project a dialog opened from session `id` is in, as its row is listed (projectOf); none: `cwd`, Home's. */
export const projectAt = (id: string | undefined, cwd: string) => id === undefined ? cwd : (rowOf(id)?.run?.cwd ?? homeFolderOf(id, cwd));

type BranchFolder = { cwd: string; sessionId?: string };
type Navigation = { close: 1; home?: true; open?: string };
type Consent = { folder: string; attempt: number };
type BranchNote = { level: "info" | "warn" | "error"; text: string; signIn?: boolean; trust?: Consent };

/** A Git error may already name the action. Keep acronyms and branch names intact. */
function branchFailure(e: unknown, what?: string): BranchNote {
    const why = e instanceof Error ? e.message : String(e);
    const text = !what || /^(Can't|Couldn't|Cannot) /.test(why) ? why
        : `${what}: ${/^[A-Z]([a-z]|\s)/.test(why) ? why[0]!.toLowerCase() + why.slice(1) : why}`;
    return { text, level: "error", signIn: e instanceof RpcError && e.code === "sign_in" };
}

/** What follows a successful checkout. Keep the draft even if the user left while the new session was opening. */
async function begin(made: GitPrWorktree, at: HomeAt, project: string, text?: string, current?: () => boolean) {
    const h = await createSession(made.path, at, undefined, project).catch((e: unknown) => {
        if (e instanceof RpcError && e.code === "needs_trust" && !e.folder) throw new RpcError(e.message, e.code, made.path);
        throw e;
    });
    h.addDraft({ text: text ?? `Pull request #${made.pr.number}: ${made.pr.title}\n${made.pr.url}\n\n` });
    if (current && !current()) return;
    setApp({ activeId: h.id, homeCwd: homeFolderOf(h.id, h.view.state.cwd) });
    requestComposerFocus();
    toast(made.reused ? `Opened #${made.pr.number} in ${made.branch}` : `Checked out #${made.pr.number} on ${made.branch}`, "success");
    return h.id;
}

/** From a review: use the application's trust prompt. The pickers can ask inline. */
export async function openPrSession(made: GitPrWorktree, at: HomeAt, project: string, text: string): Promise<void> {
    try {
        await begin(made, at, project, text);
    } catch (e) {
        if (!(e instanceof RpcError && e.code === "needs_trust")) throw e;
        requestTrust(e.folder ?? made.path, () => void openPrSession(made, at, project, text).catch(reportError), undefined, undefined, at.there?.link ?? rpc, at.there?.on);
    }
}

type Refresh = {
    list?: () => void;
    sync?: (v?: GitSyncInfo) => void;
    home?: () => void;
    focus?: () => void;
};

/** One picker, one connection. A trust button names the attempt as well as the folder. */
export function createBranchActions(where: BranchFolder, refresh: Refresh = {}) {
    const id = where.sessionId;
    const at = folderAt(id), { link } = at;
    const owner = gitDialog(), session = app.activeId;
    const [busy, setBusy] = createSignal<string>();
    const [note, setNote] = createSignal<BranchNote>();
    type Work = () => Promise<Navigation | void>;
    let open = true, attempt = 0, revision = 0;
    let repeat: Work | undefined;
    onCleanup(() => { open = false; });
    const here = () => {
        if (app.activeId !== session) return false;
        const now = id ? linkedMachine(id) : homeAt().there;
        if (now?.on !== at.there?.on || now?.link !== at.there?.link) return false;
        return (id ? handleFor(id)?.view.state.cwd : app.homeCwd) === where.cwd;
    };
    const current = () => open && gitDialog() === owner && here();
    const finish = (result: Navigation) => {
        if (!open || gitDialog() !== owner) return;
        open = false;
        if (owner) setGitDialog(undefined);
        return result;
    };
    const edit = () => {
        ++revision;
        repeat = undefined;
        if (note()?.level === "error") setNote(undefined);
    };
    const run = async (key: string, what: string, work: Work, trust?: string): Promise<Navigation | void> => {
        if (busy() || !current()) return;
        const before = revision;
        ++attempt;
        repeat = undefined;
        setBusy(key);
        setNote(undefined);
        try {
            if (trust) {
                await link.call("projects.trust", { path: trust, trust: true });
                if (!current() || revision !== before) return;
            }
            return await work();
        } catch (e) {
            if (!current() || revision !== before) return reportError(e);
            const failure = branchFailure(e, what);
            if (e instanceof RpcError && e.code === "needs_trust" && e.folder) {
                const folder = e.folder;
                if (!failure.text.includes(folder)) failure.text += ` (${folder})`;
                failure.trust = { folder, attempt };
                repeat = () => run(key, what, work, folder);
            }
            setNote(failure);
            // A refused pull may have fetched new branches.
            if (key === "pull") {
                refreshBranchCounts();
                refresh.list?.();
            }
            refresh.sync?.();
        } finally {
            setBusy(undefined);
            if (current()) refresh.focus?.();
        }
    };
    function trust(shown: Consent) {
        const prompt = note()?.trust;
        if (prompt && shown.attempt === prompt.attempt && shown.folder === prompt.folder) return repeat?.();
    }
    function changed() {
        afterGit();
        if (current() && !id) refresh.home?.();
    }
    const readSync = () => link.call("git.sync", where).catch(() => undefined);
    const readBranches = () => link.call("git.branches", where);
    const branchPull = (branch: () => string | undefined) => watchPullRequest(() => id ? handleFor(id) : undefined, branch, here).pr;
    const readPrs = () => link.call("git.pullRequests", where).then(
        (data) => ({ data, error: undefined }),
        (e: unknown) => ({ data: undefined, error: branchFailure(e) }),
    );

    // Desktop dismisses the dialog to show the sign-in card. On the phone
    // the page stays open, so keep it busy until its list has refreshed.
    const signInSession = id ?? session;
    const signIn = async (shown: BranchNote | undefined, resume: () => void | Promise<void>) => {
        if (!signInSession || !shown?.signIn || busy() || !current()) return;
        setBusy("signIn");
        if (owner) setGitDialog(undefined);
        try {
            const answer = await link.call("session.askSignIn", { id: signInSession, target: "gh" });
            if (answer !== "signed-in" || !(owner ? here() && !gitDialog() : current())) return;
            setNote(undefined);
            await resume();
        } catch (e) {
            reportError(e);
        } finally {
            setBusy(undefined);
        }
    };
    const fetchNow = () => run("fetch", "Can't fetch", async () => {
        const r = await link.call("git.fetch", where);
        changed();
        if (!current()) return;
        refresh.sync?.(r);
        refresh.list?.();
        setNote({ level: "info", text: `Fetched ${r.remote}.` });
    });
    const pull = () => run("pull", "Can't pull", async () => {
        const r = await link.call("git.pull", where);
        changed();
        if (!current()) return;
        refresh.list?.();
        refresh.sync?.();
        if (r.result === "pulled") setNote({ level: "info", text: `Pulled ${plural(r.pulled ?? r.behind, "commit")} from ${r.upstream}.` });
        else if (r.result !== "current") setNote({ level: "warn", text: `Diverged from ${r.upstream}: merge or rebase in a terminal.` });
        else if (r.ahead) setNote({ level: "info", text: "Nothing to pull." });
    });
    const moved = (text: string) => {
        changed();
        toast(text, "success");
        if (current()) return finish({ close: 1 });
    };
    const switchTo = (branch: string, remote?: boolean) =>
        run("switch", `Can't switch to ${branch}`, async () => {
            const r = await link.call("git.switch", { ...where, branch, ...(remote ? { remote } : {}) });
            return moved(r.created ? `Switched to new branch ${r.branch}` : `Switched to ${r.branch}`);
        });
    const create = (name: string) =>
        run("switch", `Can't create ${name.length > 60 ? `${name.slice(0, 57)}…` : name}`, async () => {
            const r = await link.call("git.createBranch", { ...where, name });
            return moved(`Created ${r.branch}`);
        });
    const start = (ref: string) => {
        // A checkout and the worktree's own configuration can each require trust.
        // Retry just the part that failed. Stay busy through session creation.
        let made: GitPrWorktree | undefined;
        const project = projectAt(id, where.cwd);
        return run(ref, "", async () => {
            if (!made) {
                made = await link.call("git.prWorktree", { ...where, pr: ref });
                changed();
            }
            if (!current()) return;
            const opened = await begin(made, at, project, undefined, current);
            if (opened) return finish({ close: 1, open: opened });
        });
    };
    const worktree = (path: string, existing?: string) => run("worktree", "", async () => {
        if (existing) {
            const row = rowOf(existing);
            if (!row || row.archived || (row.machine ?? "") !== (branchMachine(id, at) ?? "") || !(row.cwd === path || row.cwd.startsWith(path + "/"))) return;
            activate(existing);
            return finish({ close: 1, open: existing });
        }
        if (id) newSession(path, machineFor(id));
        else await openProject(path, true, current);
        if (app.homeCwd !== path || app.activeId !== undefined || !open) return;
        setHomeDirect(homeKey(path, homeOn()));
        return finish({ close: 1, home: true });
    });
    return {
        at, busy, note, edit, trust, current, signInSession, signIn,
        readSync, readBranches, branchPull, readPrs, fetchNow, pull, switchTo, create, start, worktree,
    };
}
