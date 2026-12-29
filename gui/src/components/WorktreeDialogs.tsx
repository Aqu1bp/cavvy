// Creating and removing a Git worktree from the new-chat worktree picker. The
// server checks everything again; these only collect the choice and show its
// answer next to the field it's about. A new worktree may get the project's
// setup script, typed into a terminal tab there: shown here first, skippable,
// and only in a repository the user trusted (the server holds the gate).

import { createSignal, For, Show } from "solid-js";
import { Check, ShieldAlert } from "lucide-solid";
import type { CreateWorktreeResult, WorktreeInfo } from "@shared/protocol";
import { createWorktreeForm, createWorktreeRemoval, type Field } from "../lib/worktree-form";
import { worktreeHome } from "../state/worktree-home";
import { tildify } from "../lib/format";
import { draftedBy } from "../lib/model-name";
import { setupTabLabel } from "../lib/setup";
import { app, homeDraftKey, homeOn, rpcFor, toast, trustRequest } from "../state/app";
import { composerStorage } from "../lib/drafts";
import { chooseFolder } from "../state/actions";
import { requestComposerFocus, setFolderPickerOpen, setupObscured, terminalActions } from "../state/ui";
import { Dialog } from "./ui/Dialog";
import { Spinner } from "./ui/bits";
import "../styles/worktree-dialogs.css";

export interface NewWorktreeRequest {
    /** The folder the picker was opened in. */
    cwd: string;
    /** The main worktree's root. */
    main: string;
    /** Its current branch, or HEAD's commit when detached. */
    base: string;
}

export function NewWorktreeDialog(p: { request: NewWorktreeRequest; onClose: () => void }) {
    const r = p.request;
    // Home's machine, as it was when the dialog opened: the repository is there.
    const rpc = rpcFor(undefined);
    const on = homeOn();
    const away = on !== undefined;
    const home = worktreeHome(rpc, on, r.cwd);
    const {
        branch, setBranch, base, setBase, setFolder, name, error, busy, submit,
        about, suggesting, suggested, suggest, note, skipSetup, setSkipSetup, trusting, trustRepository,
    } = createWorktreeForm(rpc, r, () => composerStorage.draft(homeDraftKey()), home.current);
    const formId = "new-worktree-form";
    /** A folder elsewhere the user chose to create it in. */
    const [parent, setParent] = createSignal<string>();
    const dir = () => parent() ?? `${r.main}/.claude/worktrees`;
    const target = () => `${dir().replace(/\/+$/, "")}/${name()}`;
    const errorFor = (f: Field) => (error()?.field === f ? error()!.message : undefined);
    const close = () => !busy() && p.onClose();
    const runs = () => { const n = note(); return n.kind === "runs" ? n : undefined; };
    const untrusted = () => { const n = note(); return n.kind === "untrusted" ? n : undefined; };
    const unreadable = () => { const n = note(); return n.kind === "error" ? n : undefined; };

    /** In the new worktree, now open: a tab of its own, with the command typed once its shell is reading. */
    const startSetup = (made: CreateWorktreeResult, setup: NonNullable<CreateWorktreeResult["setup"]>) => {
        // Run tries it again as a plain script run, as the project scripts menu does.
        const didnt = () => toast("Setup script didn't run", "warn", terminalActions.runScript ? { label: "Run", run: () => terminalActions.runScript?.(made.path, setup.script) } : undefined);
        // A tab outside the project on screen would run where nobody sees it; so would one under Settings or a dialog.
        if (app.activeId || homeOn() !== on || rpcFor(undefined) !== rpc || app.homeCwd !== made.path || setupObscured() || trustRequest() || !terminalActions.runScript) return didnt();
        terminalActions.runScript(made.path, setup.script, { ticket: setup.ticket, label: setupTabLabel(made.path), command: setup.script.command });
    };

    const choose = async () => {
        const o = { title: "Choose where to create the worktree", action: "Create it here", start: r.main };
        // Another machine's folders are chosen from its own, not this computer's picker.
        const chosen = await (away ? new Promise<string | undefined>((then) => setFolderPickerOpen({ then, link: rpc, ...o })) : chooseFolder(o));
        if (chosen) setParent(chosen);
    };

    const create = async (trust?: string) => {
        const made = await submit(trust, parent() ? target() : undefined);
        if (!made) return;
        p.onClose();
        if (made.setupError) toast("Worktree created. Setup didn't run.", "warn");
        else toast("Created worktree " + made.branch, "success");
        if (await home.created(made.path)) requestComposerFocus();
        if (made.setup) startSetup(made, made.setup);
    };

    return (
        <Dialog
            open
            onClose={close}
            title="New worktree"
            subtitle="A new branch, checked out in a folder of its own."
            width={520}
            footer={
                <>
                    <Show when={busy()}>
                        <span class="dlg-foot-note wt-busy">
                            <Spinner size={13} />
                            Checking out files…
                        </span>
                    </Show>
                    <button type="button" class="btn" disabled={busy()} onClick={close}>
                        Cancel
                    </button>
                    <Show
                        when={error()?.code === "needs_trust"}
                        fallback={
                            <button type="submit" form={formId} class="btn btn-primary" disabled={busy() || trusting() || note().kind === "loading" || !branch().trim() || !name()}>
                                Create
                            </button>
                        }
                    >
                        <button type="button" class="btn btn-primary" disabled={busy() || trusting() || note().kind === "loading"} onClick={() => void create(error()?.folder ?? r.cwd)}>
                            Trust and create
                        </button>
                    </Show>
                </>
            }
        >
            <form
                id={formId}
                class="form-stack"
                onSubmit={(e) => {
                    e.preventDefault();
                    void create();
                }}
            >
                <label class="field">
                    <span class="field-label">Branch name</span>
                    <input class="input mono" autofocus aria-label="Branch name" spellcheck={false} autocomplete="off" placeholder="feature/my-change" maxLength={200} disabled={busy()} value={branch()} onInput={(e) => setBranch(e.currentTarget.value)} aria-invalid={Boolean(errorFor("branch"))} />
                    <Show when={errorFor("branch") ?? suggested()?.error}>{(m) => <span class="field-hint field-error">{m()}</span>}</Show>
                    <span class="field-hint">
                        <button type="button" class="link-btn" disabled={busy() || suggesting() || !about()} title={about() ? (suggested()?.model ? `Suggested by ${draftedBy(suggested()!.model!)}` : undefined) : "Describe the task first"} onClick={() => void suggest()}>
                            {suggesting() ? "Suggesting…" : "Suggest a name"}
                        </button>
                    </span>
                </label>
                <label class="field">
                    <span class="field-label">Base</span>
                    <input class="input mono" spellcheck={false} autocomplete="off" placeholder="HEAD" maxLength={200} disabled={busy()} value={base()} onInput={(e) => setBase(e.currentTarget.value)} aria-invalid={Boolean(errorFor("base"))} />
                    <Show when={errorFor("base")} fallback={<span class="field-hint">The branch or commit the new branch starts from.</span>}>
                        {(m) => <span class="field-hint field-error">{m()}</span>}
                    </Show>
                </label>
                <div class="field">
                    <span class="field-label" id="wt-location">
                        Location
                    </span>
                    <div class="wt-location" role="group" aria-labelledby="wt-location" title={target()}>
                        <span class="wt-dir mono truncate">{tildify(dir().replace(/\/+$/, ""), app.hello?.homeDir)}/</span>
                        <input id="wt-folder" class="input mono wt-folder" placeholder="folder" aria-label="Folder name" spellcheck={false} autocomplete="off" maxLength={255} disabled={busy()} value={name()} onInput={(e) => setFolder(e.currentTarget.value)} aria-invalid={Boolean(errorFor("location"))} />
                    </div>
                    <span class="wt-location-foot">
                        <Show when={errorFor("location")}>{(m) => <span class="field-hint field-error">{m()}</span>}</Show>
                        <Show
                            when={parent()}
                            fallback={
                                <button type="button" class="link-btn" disabled={busy()} onClick={() => void choose()}>
                                    Choose another folder…
                                </button>
                            }
                        >
                            <button type="button" class="link-btn" disabled={busy()} onClick={() => setParent(undefined)}>
                                Use .claude/worktrees
                            </button>
                        </Show>
                    </span>
                </div>
                <Show when={note().kind === "loading"}>
                    <span class="field-hint">Checking the project's setup script…</span>
                </Show>
                <Show when={runs()}>
                    {(n) => (
                        <div class="wt-setup">
                            <p class="wt-setup-text">
                                The setup script <strong>{n().script.name}</strong> runs once it's created:
                            </p>
                            <code class="wt-setup-cmd mono">{n().script.command}</code>
                            <label class="check" data-disabled={busy() || undefined}>
                                <input type="checkbox" checked={skipSetup()} disabled={busy()} onChange={(e) => setSkipSetup(e.currentTarget.checked)} />
                                <span class="check-box" aria-hidden="true">
                                    <Check size={11} stroke-width={3} />
                                </span>
                                <span class="check-label">Don't run it this time</span>
                            </label>
                        </div>
                    )}
                </Show>
                <Show when={untrusted()}>
                    {(n) => (
                        <div class="note" data-tone="amber">
                            <ShieldAlert size={14} />
                            <span class="note-body">
                                Not trusted, so <strong>{n().script.name}</strong> won't run.
                            </span>
                            <button type="button" class="btn btn-sm" title="Also turns on its settings, hooks and MCP servers" disabled={busy() || trusting()} onClick={() => void trustRepository()}>
                                {trusting() ? <Spinner size={12} /> : "Trust this repository"}
                            </button>
                        </div>
                    )}
                </Show>
                <Show when={unreadable()}>
                    {(n) => (
                        <div class="note" data-tone="amber">
                            <ShieldAlert size={14} />
                            <span class="note-body">Couldn't read the project scripts: no setup script runs. {n().message}</span>
                        </div>
                    )}
                </Show>
                <Show when={errorFor("general")}>
                    {(m) => (
                        <div class="note" data-tone="red" role="alert">
                            <ShieldAlert size={14} />
                            <span class="note-body">{m()}</span>
                        </div>
                    )}
                </Show>
            </form>
        </Dialog>
    );
}

/** The ignored files and folders Git would delete with a worktree: removal waits for the user to agree to exactly these. */
export function IgnoredFiles(p: { names: string[]; total: number }) {
    return (
        <div class="wt-ignored">
            <p class="wt-ignored-head">Ignored {p.total === 1 ? "file" : "files"} Git would delete</p>
            <ul>
                <For each={p.names}>{(n) => <li class="mono">{n}</li>}</For>
                <Show when={p.total > p.names.length}>
                    <li>and {p.total - p.names.length} more</li>
                </Show>
            </ul>
        </div>
    );
}

export interface RemoveWorktreeRequest {
    /** The folder the picker was opened in: the request names it, and trusting means trusting it. */
    cwd: string;
    /** The main worktree's root: a new chat moves there if it was in the removed one. */
    main: string;
    worktree: WorktreeInfo;
}

export function RemoveWorktreeDialog(p: { request: RemoveWorktreeRequest; onClose: () => void }) {
    // Read now: once the dialog is closed, what it was opened with can't be (the picker's Show has let go of it).
    const { worktree: w, cwd, main } = p.request;
    const rpc = rpcFor(undefined);
    const home = worktreeHome(rpc, homeOn(), cwd);
    const { busy, error, ignored, submit } = createWorktreeRemoval(rpc, cwd, w.path, home.current);
    const close = () => !busy() && p.onClose();
    const remove = async (deleteIgnored?: string, trust?: string) => {
        if (!await submit(deleteIgnored, trust)) return;
        p.onClose();
        toast(`Removed worktree ${tildify(w.path, app.hello?.homeDir)}`, "success");
        await home.removed(w.path, main);
    };
    return (
        <Dialog
            open
            onClose={close}
            title="Remove this worktree?"
            subtitle={<span class="mono wt-sub-path">{tildify(w.path, app.hello?.homeDir)}</span>}
            width={480}
            footer={
                <>
                    <button type="button" class="btn" disabled={busy()} onClick={close}>
                        Cancel
                    </button>
                    <Show
                        when={error()?.code === "needs_trust"}
                        fallback={
                            <button type="button" class="btn btn-danger-solid" disabled={busy()} onClick={() => void remove(ignored()?.confirm)}>
                                <Show when={busy()}>
                                    <Spinner size={13} />
                                </Show>
                                {ignored() ? "Delete them and remove" : "Remove"}
                            </button>
                        }
                    >
                        <button type="button" class="btn btn-danger-solid" disabled={busy()} onClick={() => void remove(ignored()?.confirm, error()?.folder ?? cwd)}>
                            Trust and remove
                        </button>
                    </Show>
                </>
            }
        >
            <p class="dlg-text">
                <Show when={w.branch} fallback="Its commit stays in the repository.">
                    Branch <code>{w.branch}</code> is kept.
                </Show>
                <Show when={!w.exists}> Its folder is already gone.</Show>
            </p>
            <Show when={w.exists && !ignored()}>
                <div class="note">
                    <ShieldAlert size={14} />
                    <span class="note-body">Uncommitted changes stop the removal.</span>
                </div>
            </Show>
            <Show when={ignored()}>{(i) => <IgnoredFiles names={i().names} total={i().total} />}</Show>
            <Show when={error()}>
                {(m) => (
                    <div class="note" data-tone="red" role="alert">
                        <ShieldAlert size={14} />
                        <span class="note-body">{m().message}</span>
                    </div>
                )}
            </Show>
        </Dialog>
    );
}
